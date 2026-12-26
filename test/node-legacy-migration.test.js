import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { AgentBroker } from "../src/agent-broker.js";
import { applyStagedConfig, rollbackNode, stageAndValidate, validateInventory, RUNTIME } from "../src/bird.js";
import { nodeProcess } from "../src/node-process.js";
import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import { setupResourceApi } from "./helpers/resource-api.js";

async function fixture(t, overrides = {}) {
  const blocked = t.mock.method(nodeProcess, "run", async () => assert.fail("unexpected SSH access"));
  t.after(() => assert.equal(blocked.mock.callCount(), 0));
  const inventory = validateInventory({ nodes: [{
    id: "old", name: "Old", transport: "ssh", sshHost: "router.example", routerId: "192.0.2.1",
    deploymentMode: "legacy", ...overrides,
  }] });
  const h = await setupResourceApi(t, { inventory });
  const broker = new AgentBroker({ database: h.database });
  await broker.initialize();
  t.after(() => broker.close());
  h.outputs.set("old:bird.inspect", "BIRD version 2.17\n---BIRDBOX---\n");
  const service = new NodeOnboardingService({
    agentControllerUrl: "https://controller.example", agentBroker: broker,
    store: h.store, withDeploymentLock: h.lock, deploymentService: h.deploymentService,
    addEvent: () => {}, getEvents: () => [],
  });
  const register = token => broker.register({ nodeId: "old", token, agentVersion: "fixture", protocolVersion: 1 });
  const mark = () => h.failures.set("old:bird.stage", ({ deploymentId }) => ({ ok: true, result: { rollbackPrepared: deploymentId } }));
  return { ...h, node: inventory.nodes[0], service, broker, register, mark };
}

test("new and stored legacy Agents cannot publish an installer or claim a parser-only deployment", async t => {
  const { broker, calls, service, node } = await fixture(t, { transport: "agent" });
  const fresh = { ...node, id: "fresh" };
  for (const operation of ["create", "test", "createSetupScript"]) {
    await assert.rejects(service[operation](fresh), { code: "AGENT_INCLUDE_REQUIRED" });
  }
  const token = await broker.issueToken(node.id);
  await assert.rejects(service.createReinstallScript(node.id), { code: "AGENT_INCLUDE_REQUIRED" });
  await assert.rejects(service.createSetupScript({ ...node, deploymentMode: "include", rotateCredential: true }), { code: "AGENT_INCLUDE_REQUIRED" });
  for (const operation of [stageAndValidate, applyStagedConfig, rollbackNode]) {
    const result = await operation(node, "example");
    assert.equal(result.ok, false);
    assert.match(result.stderr, /Include/);
  }
  assert.deepEqual(calls, []);
  assert.equal(broker.authenticate(node.id, token), true);
});

test("migrating a whole-file SSH node requires the actual legacy paths to match before issuing credentials", async t => {
  const { broker, service, calls } = await fixture(t, { socketPath: "/wrong/instance.ctl" });
  await assert.rejects(service.createAgentUpgradeScript("old"), { code: "LEGACY_INSTANCE_MISMATCH" });
  await assert.rejects(service.promoteToAgent("old"), { code: "LEGACY_INSTANCE_MISMATCH" });
  assert.equal(broker.hasCredential("old"), false);
  assert.deepEqual(calls, []);
});

test("SSH migration pins the original running instance, requires a prepared fragment and confirms the Agent backup", async t => {
  const h = await fixture(t);
  const { payload } = await h.service.createAgentUpgradeScript("old");
  const fragment = RUNTIME.configPath + ".agent.conf";
  const script = payload.script;
  for (const expected of [
    "MAIN_CONFIG='" + RUNTIME.configPath + "'", "GENERATED_CONFIG='" + fragment + "'",
    "SOCKET_PATH='" + RUNTIME.socketPath + "'", "apply_bird_include existing",
  ]) assert.ok(script.includes(expected));
  assert.doesNotMatch(script, /\/etc\/bird\/bird\.conf/);
  assert.ok(script.indexOf("准备普通文件") < script.indexOf('download "$AGENT_URL"'));
  const parsed = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  await h.register(payload.agentToken);
  h.failures.set("old:bird.access", "missing include");
  await assert.rejects(h.service.promoteToAgent("old"), /missing include/);
  assert.deepEqual(h.calls.map(call => call.method), ["bird.access"]);
  h.failures.clear();
  await assert.rejects(h.service.promoteToAgent("old"), { code: "AGENT_ROLLBACK_REQUIRED" });
  assert.equal(h.calls.at(-1).method, "bird.stage");
  assert.equal((await h.store.read()).nodes[0].transport, "ssh");
  h.mark();
  h.failures.set("old:bird.apply", "configure failed");
  await assert.rejects(h.service.promoteToAgent("old"), /configure failed/);
  const last = h.calls.at(-1);
  assert.equal(last.method, "bird.rollback");
  assert.equal(last.params.mainConfigPath, RUNTIME.configPath);
  assert.equal(last.params.generatedConfigPath, fragment);
  assert.equal((await h.store.read()).nodes[0].transport, "ssh");
  h.failures.delete("old:bird.apply");
  const { payload: committed } = await h.service.promoteToAgent("old");
  assert.equal(committed.node.transport, "agent");
  assert.equal(committed.node.deploymentMode, "include");
  assert.equal(committed.node.mainConfigPath, RUNTIME.configPath);
  assert.equal(committed.node.generatedConfigPath, fragment);
  assert.equal(committed.node.socketPath, RUNTIME.socketPath);
  assert.doesNotMatch(h.calls.at(-1).params.config, /router id|protocol device/);
});
