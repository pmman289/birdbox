import test from "node:test";
import assert from "node:assert/strict";

import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";

async function setup(t, options = {}) {
  const nodeId = "delivery_agent";
  const broker = new AgentBroker({ database: new MemoryDatabase(), ...options });
  t.after(() => broker.close());
  await broker.initialize();
  const token = await broker.issueToken(nodeId);
  const register = (capabilities = ["bird.apply", "bird.inspect", "task.delivery_ack"]) =>
    broker.register({ nodeId, token, agentVersion: "test", protocolVersion: 1, capabilities });
  await register();
  return {
    broker, nodeId, token, register,
    poll: (ack = true) => broker.poll(nodeId, token, 25_000, undefined, ack),
    confirm: task => broker.heartbeat(nodeId, token, task.taskId, task.deliveryId).accepted,
    finish: (task, stdout = "") => broker.result({ nodeId, taskId: task.taskId, ok: true, stdout }, token, task.deliveryId),
  };
}

test("a lost poll response can be retried but only one confirmed attempt may complete a mutation", async t => {
  const { broker, nodeId, token, poll, confirm, finish } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const pending = broker.dispatch(nodeId, "bird.apply");
  const lost = await poll();
  assert.ok(lost.deliveryId);
  assert.equal(broker.stats().awaitingConfirmation, 1);
  assert.equal(finish(lost), false);
  assert.equal(broker.result({ nodeId, taskId: lost.taskId, ok: true }, token), false);
  const waiting = poll();
  t.mock.timers.tick(10_000);
  const current = await waiting;
  assert.equal(current.taskId, lost.taskId);
  assert.notEqual(current.deliveryId, lost.deliveryId);
  assert.equal(confirm(lost), false);
  assert.equal(confirm(current), true);
  assert.equal(confirm(current), true);
  assert.equal(broker.stats().awaitingConfirmation, 0);
  assert.equal(finish(lost, "incorrect"), false);
  broker.requeue(lost);
  broker.requeue(current);
  t.mock.timers.tick(20_000);
  assert.equal(broker.stats().queued, 0);
  assert.equal(broker.stats().redeliveries, 1);
  assert.equal(finish(current, "committed"), true);
  assert.equal(finish(current, "duplicate"), true);
  assert.equal((await pending).stdout, "committed");
  assert.equal(broker.stats().byMethod["bird.apply"].completed, 1);
  assert.equal(broker.stats().pendingBytes, 0);
});

test("a legacy poll never gains an expiry window and an old socket cannot take back a newer delivery", async t => {
  const { broker, nodeId, poll, finish } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const pending = broker.dispatch(nodeId, "bird.apply");
  const aborted = await poll(false);
  assert.equal(aborted.deliveryId, undefined);
  broker.requeue(aborted);
  const delivered = await poll(false);
  broker.requeue(aborted);
  t.mock.timers.tick(40_000);
  assert.equal(broker.stats().redeliveries, 1);
  assert.equal(finish(delivered), true);
  assert.ok((await pending).ok);
});

test("re-registration closes old polls, rejects unconfirmed stale deliveries and checks replacement capabilities", async t => {
  const { broker, nodeId, register, poll, confirm } = await setup(t);
  const first = broker.dispatch(nodeId, "bird.apply");
  const queued = broker.dispatch(nodeId, "bird.apply");
  const offered = await poll();
  const waiter = poll();
  await register(["bird.inspect"]);
  assert.equal(await waiter, null);
  assert.equal(confirm(offered), false);
  assert.equal((await first).code, "AGENT_UPGRADE_REQUIRED");
  assert.equal((await queued).code, "AGENT_UPGRADE_REQUIRED");
  assert.equal(broker.stats().pendingBytes, 0);
  const read = broker.dispatch(nodeId, "bird.inspect");
  assert.equal((await poll()).deliveryId, undefined);
  broker.close();
  assert.equal((await read).code, "CONTROLLER_STOPPING");
});

test("delivery timeout, cancellation and close free every timer and polling slot", async t => {
  const { broker, nodeId, poll, confirm, finish } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const pending = broker.dispatch(nodeId, "bird.apply", {}, 500);
  const expired = await poll();
  t.mock.timers.tick(500);
  assert.equal((await pending).code, "AGENT_TIMEOUT");
  assert.equal(confirm(expired), false);
  assert.equal(finish(expired), false);
  assert.equal(finish(expired), false);
  assert.equal(broker.stats().lateResults, 1);
  const read = broker.dispatch(nodeId, "bird.inspect");
  const delivered = await poll();
  broker.cancel(delivered.taskId);
  assert.equal(confirm(delivered), false);
  assert.equal((await read).code, "TASK_CANCELLED");
  const waiters = [poll(), poll()];
  await assert.rejects(poll, { status: 429, code: "AGENT_POLL_LIMIT" });
  assert.equal(broker.stats().waitingPolls, 2);
  broker.close();
  assert.deepEqual(await Promise.all(waiters), [null, null]);
  t.mock.timers.tick(300_000);
  assert.equal(broker.stats().waitingPolls, 0);
  assert.equal(broker.stats().redeliveries, 0);
  assert.equal(broker.stats().pendingBytes, 0);
  assert.equal(broker.stats().timeouts, 1);
});

test("queue snapshots wire data, refuses invalid parameters and protects against task id reuse", async t => {
  const { broker, nodeId, poll, finish } = await setup(t, { makeId: () => "fixed" });
  for (const params of [null, [], { n: Infinity }, { toJSON() { return undefined; } }]) {
    assert.equal((await broker.dispatch(nodeId, "bird.apply", params)).code, "INVALID_TASK");
  }
  const input = { resources: [{ content: "原文" }] };
  const bytes = Buffer.byteLength(JSON.stringify(input));
  const first = broker.dispatch(nodeId, "bird.apply", input);
  input.resources[0].content = "modified";
  assert.equal((await broker.dispatch(nodeId, "bird.apply", {})).code, "INVALID_TASK");
  const task = await poll(false);
  assert.equal(task.params.resources[0].content, "原文");
  assert.equal(broker.stats().pendingBytes, bytes);
  finish(task);
  assert.ok((await first).ok);
  assert.equal((await broker.dispatch(nodeId, "bird.apply", {})).code, "INVALID_TASK");
});

test("credential corruption and duplicates never activate a partial cache or overwrite saved data", async () => {
  const key = "agent_credentials";
  const good = { nodeId: "test", tokenHash: "a".repeat(64), revokedAt: null, createdAt: new Date().toISOString() };
  for (const value of [{}, [good, good], [good, { ...good, nodeId: "other", additionalTokenHashes: {} }]]) {
    const database = new MemoryDatabase();
    await database.createState(key, value);
    const broker = new AgentBroker({ database });
    await assert.rejects(broker.initialize(), { status: 503, code: "INVALID_AGENT_CREDENTIALS" });
    assert.equal(broker.hasCredential("test"), false);
    assert.deepEqual((await database.readState(key)).value, value);
  }
});

test("transactional rule changes require explicit support on admission and after reconnect", async t => {
  const { broker, nodeId, register } = await setup(t);
  const method = "network.ip_rules.transaction";
  await register([]);
  assert.equal((await broker.dispatch(nodeId, method)).code, "AGENT_UPGRADE_REQUIRED");
  await register([method]);
  const pending = broker.dispatch(nodeId, method);
  await register([]);
  assert.equal((await pending).code, "AGENT_UPGRADE_REQUIRED");
  assert.equal(broker.stats().pending, 0);
});
