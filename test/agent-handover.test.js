import test from "node:test";
import assert from "node:assert/strict";
import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";
import { startTestController } from "./helpers/controller.js";

const nodeId = "handover";
const registration = (token, hostname) => ({
  nodeId, token, protocolVersion: 1, hostname, agentVersion: "test",
  capabilities: ["bird.apply", "agent.self_upgrade", "task.delivery_ack"],
});
const ack = (broker, token, task) => broker.heartbeat(nodeId, token, task.taskId, task.deliveryId).accepted;
const complete = (broker, token, task) => broker.result({ nodeId, taskId: task.taskId, ok: true }, token, task.deliveryId);
const replaced = { status: 409, code: "AGENT_REGISTRATION_REPLACED" };

async function fixture(t, options = {}) {
  const database = new MemoryDatabase();
  const broker = new AgentBroker({ database, ...options });
  t.after(() => broker.close());
  await broker.initialize();
  const first = await broker.issueToken(nodeId);
  await broker.register(registration(first, "original"));
  const next = await broker.issueToken(nodeId, { preserveExisting: true });
  return { database, broker, first, next };
}

test("handover closes stale polls, rejects stale results and keeps ownership across restarts", async t => {
  const { database, broker, first, next } = await fixture(t);
  const poll = broker.poll(nodeId, first, 1000, undefined, true);
  assert.equal(broker.stats().waitingPolls, 1);
  const previous = broker.currentRegistration(nodeId);
  await broker.register(registration(next, "new"));
  assert.equal(previous.isCurrent(), false);
  assert.equal(await poll, null);
  assert.equal(broker.stats().waitingPolls, 0);
  const current = broker.currentRegistration(nodeId);
  const pending = broker.dispatch(nodeId, "bird.apply", { config: "new host only" });
  await assert.rejects(broker.poll(nodeId, first), replaced);
  await assert.rejects(broker.register(registration(first, "original")), replaced);
  const task = await broker.poll(nodeId, next, 500, undefined, true);
  assert.equal(task.params.config, "new host only");
  assert.equal(ack(broker, first, task), false);
  assert.equal(ack(broker, next, task), true);
  assert.equal(complete(broker, first, task), false);
  assert.equal(complete(broker, next, task), true);
  assert.equal((await pending).ok, true);
  assert.equal(complete(broker, first, task), false);
  assert.equal(complete(broker, next, task), true);
  assert.equal(current.isCurrent(), true);
  const saved = (await database.readState("agent_credentials")).value[0];
  const publicData = JSON.stringify([task, broker.statuses(), broker.versions(), broker.stats(), broker.pendingTasks()]);
  for (const secret of [first, next, saved.tokenHash, ...saved.additionalTokenHashes]) {
    assert.equal(publicData.includes(secret), false);
  }
  broker.close();
  const restarted = new AgentBroker({ database });
  t.after(() => restarted.close());
  await restarted.initialize();
  assert.equal(restarted.canRegister(nodeId, first), false);
  await assert.rejects(restarted.register(registration(first, "original")), replaced);
  await assert.rejects(restarted.poll(nodeId, first), replaced);
  await restarted.register(registration(next, "new"));
  assert.equal(restarted.status(nodeId).hostname, "new");
});

test("only the accepting Agent can finish a task and its heartbeat cannot extend the new Agent's lifetime", async t => {
  const { broker, first, next } = await fixture(t);
  const pending = broker.dispatch(nodeId, "agent.self_upgrade");
  const claimed = await broker.poll(nodeId, first, 500, undefined, true);
  assert.equal(ack(broker, first, claimed), true);
  const queued = broker.dispatch(nodeId, "bird.apply");
  await broker.register(registration(next, "new"));
  assert.equal((await queued).code, "AGENT_REGISTRATION_CHANGED");
  assert.equal(broker.heartbeat(nodeId, next, claimed.taskId).cancelled, true);
  assert.equal(broker.heartbeat(nodeId, first, claimed.taskId).cancelled, false);
  assert.equal(complete(broker, next, claimed), false);
  assert.equal(complete(broker, first, claimed), true);
  assert.equal((await pending).ok, true);
  const active = broker.status(nodeId);
  assert.equal(active.connected, true);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(active.lastSeenAt) + 46_000 });
  assert.deepEqual(broker.heartbeat(nodeId, first), {});
  assert.equal(broker.status(nodeId).lastSeenAt, active.lastSeenAt);
  assert.equal(broker.status(nodeId).connected, false);
  broker.heartbeat(nodeId, next);
  assert.equal(broker.status(nodeId).connected, true);
});

test("a replacement drops unacknowledged work even if an earlier poll closes late", async t => {
  const { broker, first, next } = await fixture(t);
  const old = broker.dispatch(nodeId, "bird.apply");
  const offer = await broker.poll(nodeId, first, 500, undefined, true);
  await broker.register(registration(next, "new"));
  assert.equal((await old).code, "AGENT_REGISTRATION_CHANGED");
  broker.requeue(offer);
  assert.equal(ack(broker, first, offer), false);
  assert.equal(ack(broker, next, offer), false);
  assert.equal(broker.stats().pendingBytes, 0);
  assert.equal(broker.stats().awaitingConfirmation, 0);
});

test("failed activation cannot displace an installation or let an older unused ticket take over", async t => {
  const { broker, database, first, next } = await fixture(t);
  const last = await broker.issueToken(nodeId, { preserveExisting: true });
  const original = broker.currentRegistration(nodeId);
  await assert.rejects(broker.register({ ...registration(last, "invalid"), protocolVersion: 999 }),
    { code: "AGENT_PROTOCOL_MISMATCH" });
  const error = t.mock.method(database, "mutateState", async () => { throw new Error("commit failed"); });
  await assert.rejects(broker.register(registration(next, "new")), /commit failed/);
  error.mock.restore();
  assert.equal(original.isCurrent(), true);
  assert.equal(broker.canRegister(nodeId, first), true);
  await broker.register(registration(last, "newest"));
  await assert.rejects(broker.register(registration(next, "late")), replaced);
  assert.equal(broker.status(nodeId).hostname, "newest");
});

test("a concurrent credential rotation is ordered after a blocked handover and invalidates all previous installers", async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { broker, first, next } = await fixture(t, {
    withHandoverLock: async (_id, transfer) => {
      entered.resolve();
      await release.promise;
      return transfer();
    },
  });
  const change = broker.register(registration(next, "new"));
  await entered.promise;
  const rotate = broker.rotateToken(nodeId);
  assert.equal(broker.status(nodeId).hostname, "original");
  release.resolve();
  await change;
  const newest = await rotate;
  assert.equal(broker.status(nodeId), null);
  for (const token of [first, next]) assert.equal(broker.authenticate(nodeId, token), false);
  await broker.register(registration(newest, "rotated"));
  assert.equal(broker.status(nodeId).hostname, "rotated");
});

test("controller accepts a reinstall between recovery attempts and refuses it after a durable deletion", async t => {
  let broker;
  let store;
  const controller = await startTestController(t, {
    adapters: {
      createAgentBroker(options, inventory) {
        store = inventory;
        broker = new AgentBroker(options);
        return broker;
      },
    },
  });
  const { database } = controller;
  const before = await store.read();
  const after = { ...before, nodes: [...before.nodes, { id: nodeId, transport: "agent", name: "Test", routerId: "192.0.2.1" }] };
  const active = { id: "recovery_test", direction: "rollback", before, after, forwardTargets: [], rollbackTargets: [] };
  const setJournal = () => database.mutateState("deployment_journal", {}, () => ({ value: { version: 1, active } }));
  const original = await broker.issueToken(nodeId);
  await broker.register(registration(original, "original"));
  const reinstall = await broker.issueToken(nodeId, { preserveExisting: true });
  await setJournal();
  await broker.register(registration(reinstall, "new"));
  assert.equal(broker.status(nodeId).hostname, "new");
  const later = await broker.issueToken(nodeId, { preserveExisting: true });
  Object.assign(active, { direction: "forward", before: after, after: before });
  await setJournal();
  await assert.rejects(broker.register(registration(later, "deleted")), { status: 401 });
  assert.equal(broker.canRegister(nodeId, reinstall), false);
  assert.equal(broker.status(nodeId), null);
  await assert.rejects(broker.register(registration(reinstall, "deleted")), { status: 401 });
});
