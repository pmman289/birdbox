import test from "node:test";
import assert from "node:assert/strict";
import { AgentBroker } from "../src/agent-broker.js";
import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import { validateInventory } from "../src/bird.js";
import { setupResourceApi } from "./helpers/resource-api.js";

const node = { name: "Added", transport: "agent", routerId: "192.0.2.11", id: "agent_created" };
const sshNode = {
  id: "edge", name: "Router", transport: "ssh", routerId: "192.0.2.20", sshHost: "192.0.2.20",
  sshUser: "birdbox", sshIdentity: "managed", deploymentMode: "include", mainConfigPath: "/etc/bird.conf",
  generatedConfigPath: "/etc/birdbox/generated.conf", socketPath: "/var/run/bird.ctl",
};
const ticket = setup => new URL(setup.setupScriptUrl).pathname.split("/").at(-1);

async function fixture(t) {
  const h = await setupResourceApi(t, { inventory: validateInventory({ nodes: [sshNode] }) });
  const broker = new AgentBroker({ database: h.database });
  t.after(() => broker.close());
  await broker.initialize();
  const service = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock, agentBroker: broker,
    getEvents: () => [], addEvent: () => {}, controllerPublicKey: () => "ssh-ed25519 test-key fixture",
    agentControllerUrl: "https://controller.invalid",
  });
  async function prepare() {
    const { payload } = await service.createSetupScript(node);
    const registration = { nodeId: node.id, token: payload.agentToken, agentVersion: "test", protocolVersion: 1 };
    await broker.register(registration);
    h.outputs.set(node.id + ":bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
    const { onboardingPreviewId } = (await service.test(node)).payload;
    h.calls.length = 0;
    return { request: { ...node, onboardingPreviewId }, registration, payload };
  }
  return { ...h, broker, service, prepare };
}

test("an inventory-only Agent addition holds its credential lock until commit", async t => {
  const h = await fixture(t);
  const { request, registration } = await h.prepare();
  const replace = h.database.replaceState.bind(h.database);
  const committing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(h.database, "replaceState", async (...args) => {
    if (args[0] === "inventory") {
      committing.resolve();
      await resume.promise;
    }
    return replace(...args);
  });
  const saving = h.service.create(request);
  await committing.promise;
  try { await assert.rejects(h.service.createSetupScript(node), { code: "TASK_BUSY" }); }
  finally { resume.resolve(); }
  assert.equal((await saving).status, 201);
  assert.equal(h.broker.authenticate(node.id, registration.token), true);
  assert.deepEqual(h.calls, []);
});

test("a reviewed Agent is checked again after acquiring the node lock even with no inherited resource", async t => {
  const h = await fixture(t);
  const { request, registration } = await h.prepare();
  const run = h.deploymentService.runWithNodeLocks.bind(h.deploymentService);
  t.mock.method(h.deploymentService, "runWithNodeLocks", async (ids, operation) => {
    await h.broker.register(registration);
    return run(ids, operation);
  });
  await assert.rejects(h.service.create(request), { code: "ONBOARDING_PREVIEW_STALE" });
  assert.deepEqual(h.calls, []);
  assert.equal((await h.store.read()).nodes.length, 1);
});

test("the old setup link stops working when the replacement installer activates", async t => {
  const h = await fixture(t);
  const { request, registration, payload } = await h.prepare();
  await h.service.create(request);
  const { payload: reinstall } = await h.service.createReinstallScript(node.id);
  assert.equal(await h.service.getSetupScript(ticket(payload)), payload.script);
  await h.broker.register({ ...registration, token: reinstall.agentToken });
  await assert.rejects(h.service.getSetupScript(ticket(payload)), { status: 404 });
  assert.equal(await h.service.getSetupScript(ticket(reinstall)), reinstall.script);
});

test("credential reset rejects a stale inventory or wrong node before revoking the working installation", async t => {
  const h = await fixture(t);
  const { request, registration } = await h.prepare();
  await h.service.create(request);
  const current = await h.store.read();
  const inventoryRevision = h.store.revisionOf(current);
  const rotate = { ...node, rotateCredential: true, inventoryRevision };
  const conflict = { status: 409, code: "STATE_CONFLICT" };
  await assert.rejects(h.service.createSetupScript({ ...rotate, id: "missing" }), conflict);
  await assert.rejects(h.service.createSetupScript({ ...rotate, inventoryRevision: inventoryRevision - 1 }), conflict);
  assert.equal(h.broker.authenticate(node.id, registration.token), true);
  const { payload } = await h.service.createSetupScript(rotate);
  assert.equal(h.broker.authenticate(node.id, registration.token), false);
  assert.equal(h.broker.canRegister(node.id, payload.agentToken), true);
});

test("a deleted SSH node loses its setup ticket even when both commit and readback replies are lost", async t => {
  const h = await fixture(t);
  const { payload } = await h.service.createReinstallScript(sshNode.id);
  const replace = h.database.replaceState.bind(h.database);
  const read = h.database.readState.bind(h.database);
  let lost = false;
  t.mock.method(h.database, "replaceState", async (...args) => {
    const result = await replace(...args);
    if (args[0] === "inventory") {
      lost = true;
      throw new Error("lost commit response");
    }
    return result;
  });
  t.mock.method(h.database, "readState", async (key, ...args) => {
    if (lost && key === "inventory") {
      lost = false;
      throw new Error("DB unavailable");
    }
    return read(key, ...args);
  });
  await assert.rejects(h.service.decommission(sshNode.id, true), { code: "COMMIT_OUTCOME_UNKNOWN" });
  await h.deploymentService.recover();
  assert.equal((await h.store.read()).nodes.length, 0);
  await assert.rejects(h.service.getSetupScript(ticket(payload)), { status: 404 });
});
