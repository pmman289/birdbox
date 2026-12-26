import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { nodeController } from "./helpers/node-controller.js";
const { validateInventory } = await import("../src/bird.js");
const { MemoryDatabase } = await import("../src/database.js");
const { AgentBroker } = await import("../src/agent-broker.js");
const { deploymentPlan } = await import("../src/deployment-plan.js");
const { configBundleForNode, emptyConfigForNode } = await import("../src/inventory-domain.js");

const ssh = { name: "Managed SSH node", transport: "ssh", sshHost: "router.example", sshUser: "birdbox", routerId: "192.0.2.1" };
const globalDefine = { id: "global", nodeIds: null, name: "GLOBAL_TEST", label: "Global", type: "expression", value: "42" };
const initial = () => validateInventory({ nodes: [], defines: [globalDefine] });

function barrier() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let holding = true;
  return {
    entered: entered.promise, release: release.resolve,
    async pause({ command }) {
      if (!holding || !command.includes("bird -p -c")) return;
      holding = false;
      entered.resolve();
      await release.promise;
    },
  };
}

test("SSH onboarding validates the physical target before create, allowing disjoint probes", { timeout: 8000 }, async t => {
  let failure = "/bin/sh: Permission denied";
  const gate = barrier();
  const h = await nodeController(t, { inventory: initial(), respond: async call => {
    if (failure && call.command.includes("BIRDBOX-ACCESS")) throw Object.assign(new Error("ssh"), { stderr: failure });
    await gate.pause(call);
  } });
  const probe = body => h.request("POST", "/api/nodes/test", body);
  const denied = await probe(ssh);
  assert.equal(denied.status, 422);
  assert.match(denied.body.error, /SSH 公钥认证成功/);
  failure = null;
  const first = probe(ssh);
  try {
    await gate.entered;
    const collision = await h.request("POST", "/api/nodes", { ...ssh, sshHost: "ROUTER.EXAMPLE." });
    assert.equal(collision.status, 409);
    assert.equal(collision.body.code, "TASK_BUSY");
    assert.equal((await probe({ ...ssh, sshHost: "other.example", routerId: "192.0.2.3" })).status, 200);
    assert.equal((await h.request("GET", "/api/health")).body.deploymentLocked, false);
  } finally {
    gate.release();
  }
  assert.equal((await first).status, 200);
  const created = await h.request("POST", "/api/nodes", ssh);
  assert.equal(created.status, 201);
  assert.ok(h.calls.some(call => call.input?.includes("define GLOBAL_TEST = 42;")));
  const path = "/api/nodes/" + created.body.node.id;
  const updated = await h.request("PUT", path, { sshHost: "replacement.example", sshPort: 2200, igpAddress: "10.0.0.1" });
  assert.equal(updated.status, 200);
  assert.ok(h.calls.some(call => call.args.includes("2200") && call.args.includes("birdbox@replacement.example")));
  const before = h.calls.length;
  const renamed = await h.request("PUT", path, { name: "Renamed SSH node" });
  assert.deepEqual(renamed.body.deployment.nodeIds, []);
  assert.equal(h.calls.length, before);
  const removed = await h.request("DELETE", path);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.deployment.applied, true);
  const staged = h.calls.filter(call => call.input).at(-1);
  assert.match(staged.input, /included by the system BIRD configuration/);
  assert.doesNotMatch(staged.input, /GLOBAL_TEST/);
});

test("forced removal waits for the active session preview and drops scoped resources without remote cleanup", { timeout: 8000 }, async t => {
  const gate = barrier();
  let hold = false;
  const h = await nodeController(t, { inventory: initial(), respond: call => hold ? gate.pause(call) : undefined });
  const added = await h.request("POST", "/api/nodes", ssh);
  assert.equal(added.status, 201);
  const nodeId = added.body.node.id;
  const peer = await h.request("POST", `/api/nodes/${nodeId}/peers`, { name: "Peer", address: "192.0.2.2", asn: 65002, port: 179 });
  assert.equal(peer.status, 201);
  const session = {
    nodeId, peerId: peer.body.peer.id, protocolName: "preview_bgp", localAddress: "192.0.2.1",
    localAsn: 65001, localPort: 179, enabled: false,
  };
  const scoped = await h.request("POST", "/api/defines", { nodeId, label: "Node-only", name: "NODE_ONLY", type: "expression", value: "7" });
  assert.equal(scoped.status, 201);
  assert.equal((await h.request("POST", "/api/sessions/apply", session)).status, 200);
  const enabled = await h.request("POST", "/api/sessions/apply", { ...session, enabled: true });
  assert.equal(enabled.status, 202);
  assert.equal(enabled.body.applied, true);
  assert.equal(enabled.body.established, false);
  hold = true;
  const preview = h.request("POST", "/api/sessions/preview", session);
  let removal;
  let before;
  try {
    await gate.entered;
    before = h.calls.length;
    removal = h.request("DELETE", `/api/nodes/${nodeId}?force=true`);
    await nextTurn();
    assert.equal((await h.request("GET", "/api/health")).body.deploymentLocked, false);
  } finally {
    gate.release();
  }
  assert.equal((await preview).status, 200);
  const forgotten = await removal;
  assert.equal(forgotten.status, 200);
  assert.equal(forgotten.body.cleanupRequired, true);
  assert.equal(forgotten.body.deployment.applied, false);
  assert.deepEqual(forgotten.body.inventory.nodes, []);
  assert.deepEqual(forgotten.body.inventory.peers, []);
  assert.deepEqual(forgotten.body.inventory.sessions, []);
  assert.deepEqual(forgotten.body.inventory.defines.map(item => item.name), ["GLOBAL_TEST"]);
  assert.equal(h.calls.length, before);
});

test("controller close drains a running node check before releasing the database", { timeout: 8000 }, async t => {
  const gate = barrier();
  const h = await nodeController(t, { inventory: initial(), respond: gate.pause });
  const probe = h.request("POST", "/api/nodes/test", ssh);
  await gate.entered;
  let closed = false;
  const shutdown = h.close().then(() => { closed = true; });
  try {
    await nextTurn();
    assert.equal(closed, false);
  } finally {
    gate.release();
  }
  assert.equal((await probe).status, 200);
  await shutdown;
  assert.equal(closed, true);
});

test("a pending forward journal accepts Agent polling while blocking writes and unlocks after replay", { timeout: 10_000 }, async t => {
  const nodeId = "recovery_agent";
  const before = validateInventory({ nodes: [{ id: nodeId, name: "Recovery", transport: "agent", routerId: "192.0.2.1" }] });
  const after = validateInventory({ ...before, defines: [globalDefine] });
  const active = deploymentPlan({ configForNode: configBundleForNode, emptyConfigForNode, fail: assert.fail }, before, after, [nodeId]);
  const database = new MemoryDatabase();
  await database.createState("inventory", before);
  await database.createState("deployment_journal", { version: 1, active });
  const seed = new AgentBroker({ database });
  await seed.initialize();
  const token = await seed.issueToken(nodeId);
  seed.close();
  const h = await nodeController(t, {
    database,
    createAgentBroker: options => {
      const broker = new AgentBroker(options);
      const dispatch = broker.dispatch.bind(broker);
      broker.dispatch = (id, method, params, _timeout, opts) => dispatch(id, method, params, 3000, opts);
      return broker;
    },
  });
  const health = async () => (await h.request("GET", "/api/health")).body;
  assert.deepEqual(await health(), { status: "ok", deploymentLocked: true, recovery: "pending" });
  const savePeer = () => h.request("POST", `/api/nodes/${nodeId}/peers`, { name: "Peer", address: "192.0.2.2", asn: 65002, port: 179 });
  const blocked = await savePeer();
  assert.equal(blocked.status, 503);
  assert.match(blocked.body.error, /恢复/);
  const identity = { token, nodeId };
  const registered = await h.request("POST", "/api/agent/register", { ...identity, agentVersion: "fixture", protocolVersion: 1 });
  assert.equal(registered.status, 200);
  for (const method of ["bird.stage", "bird.apply"]) {
    const { body } = await h.request("POST", "/api/agent/tasks/poll", identity);
    assert.equal(body.task.method, method);
    assert.equal(body.task.params.deploymentId, active.id);
    const answered = await h.request("POST", `/api/agent/tasks/${body.task.taskId}/result`, { ...identity, ok: true });
    assert.equal(answered.status, 200);
  }
  for (let i = 0; i < 30 && (await health()).recovery !== "idle"; i++) await nextTurn();
  assert.deepEqual(await health(), { status: "ok", deploymentLocked: false, recovery: "idle" });
  assert.equal((await database.readState("deployment_journal")).value.active, null);
  assert.deepEqual((await database.readState("inventory")).value.defines.map(item => item.name), ["GLOBAL_TEST"]);
  assert.deepEqual(h.calls, []);
  assert.equal((await savePeer()).status, 201);
});
