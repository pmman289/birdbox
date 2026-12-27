import test from "node:test";
import assert from "node:assert/strict";

import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";

test("Agent broker registers, delivers and resolves a task", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("agent_one");
  await broker.register({ nodeId: "agent_one", token, agentVersion: "test", protocolVersion: 1 });
  const resultPromise = broker.dispatch("agent_one", "legacy.exec", { command: "true" }, 2000);
  const task = await broker.poll("agent_one", token, 1000);
  assert.equal(task?.method, "legacy.exec");
  broker.result({ taskId: task.taskId, nodeId: "agent_one", ok: true, stdout: "ok", stderr: "" }, token);
  assert.equal((await resultPromise).stdout, "ok");
});

test("Agent broker rejects revoked credentials", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("agent_two");
  await broker.revoke("agent_two");
  await assert.rejects(() => broker.register({ nodeId: "agent_two", token, agentVersion: "test", protocolVersion: 1 }), /凭据无效/);
});

test("Agent credential persistence failure leaves the working token and connection intact", async () => {
  class FailingDatabase extends MemoryDatabase {
    failWrites = false;
    async mutateState(...args) {
      if (this.failWrites && args[0] === "agent_credentials") throw new Error("database unavailable");
      return super.mutateState(...args);
    }
  }
  const database = new FailingDatabase();
  const broker = new AgentBroker({ database });
  await broker.initialize();
  const token = await broker.issueToken("durable_agent");
  await broker.register({ nodeId: "durable_agent", token, agentVersion: "test", protocolVersion: 1 });
  database.failWrites = true;
  await assert.rejects(broker.rotateToken("durable_agent"), /database unavailable/);
  await assert.rejects(broker.issueToken("durable_agent", { preserveExisting: true }), /database unavailable/);
  await assert.rejects(broker.revoke("durable_agent"), /database unavailable/);
  assert.equal(broker.authenticate("durable_agent", token), true);
  assert.equal(broker.status("durable_agent")?.connected, true);
  database.failWrites = false;
  const reloaded = new AgentBroker({ database });
  await reloaded.initialize();
  assert.equal(reloaded.authenticate("durable_agent", token), true);
});

test("Agent credential changes with a lost commit response agree with a restarted controller", async t => {
  const database = new MemoryDatabase();
  const broker = new AgentBroker({ database });
  await broker.initialize();
  const nodeId = "lost_reply";
  const other = await broker.issueToken("other");
  const persist = database.mutateState.bind(database);
  t.mock.method(database, "mutateState", async (...args) => {
    await persist(...args);
    throw new Error("connection lost after commit");
  });
  const reload = async () => {
    const loaded = new AgentBroker({ database });
    await loaded.initialize();
    assert.equal(loaded.authenticate("other", other), true);
    return [broker, loaded];
  };
  const token = await broker.issueToken(nodeId);
  await broker.register({ nodeId, token, agentVersion: "test", protocolVersion: 1 });
  const extra = await broker.issueToken(nodeId, { preserveExisting: true });
  assert.equal(broker.status(nodeId).connected, true);
  for (const instance of await reload()) {
    assert.ok(instance.authenticate(nodeId, token));
    assert.ok(instance.authenticate(nodeId, extra));
  }
  const rotated = await broker.rotateToken(nodeId);
  assert.equal(broker.status(nodeId), null);
  for (const instance of await reload()) {
    assert.equal(instance.authenticate(nodeId, token), false);
    assert.equal(instance.authenticate(nodeId, extra), false);
    assert.ok(instance.authenticate(nodeId, rotated));
  }
  await broker.revoke(nodeId);
  for (const instance of await reload()) assert.equal(instance.authenticate(nodeId, rotated), false);
});

for (const committed of [false, true]) {
  test(`an ambiguous revocation blocks the cached token until the database recovers (committed: ${committed})`, async t => {
    const database = new MemoryDatabase();
    const broker = new AgentBroker({ database });
    await broker.initialize();
    const nodeId = "uncertain";
    const token = await broker.issueToken(nodeId);
    const input = { nodeId, token, agentVersion: "test", protocolVersion: 1 };
    await broker.register(input);
    const persist = database.mutateState.bind(database);
    const loseResponse = t.mock.method(database, "mutateState", async (key, initial, mutate) => {
      await persist(key, initial, async current => {
        const result = await mutate(current);
        if (!committed) throw new Error("connection lost before commit");
        return result;
      });
      throw new Error("connection lost after commit");
    });
    const read = database.readState.bind(database);
    const failedRead = t.mock.method(database, "readState", async (key, options) => {
      if (options?.waitForWriter) throw new Error("private database message");
      return read(key, options);
    });
    await assert.rejects(broker.revoke(nodeId), { status: 503, code: "COMMIT_OUTCOME_UNKNOWN" });
    assert.equal(broker.authenticate(nodeId, token), false);
    assert.equal(broker.status(nodeId), null);
    await assert.rejects(broker.register(input), /凭据暂时无法确认/);
    failedRead.mock.restore();
    loseResponse.mock.restore();
    if (committed) await assert.rejects(broker.register(input), /凭据无效/);
    else await broker.register(input);
    const reinstalled = await broker.issueToken(nodeId, { preserveExisting: true });
    assert.equal(broker.authenticate(nodeId, token), !committed);
    assert.equal(broker.authenticate(nodeId, reinstalled), true);
  });
}

test("installation credentials preserve existing connections and survive restart until explicit revocation", async () => {
  const database = new MemoryDatabase();
  const broker = new AgentBroker({ database });
  await broker.initialize();
  const nodeId = "reinstalled_agent";
  const oldToken = await broker.issueToken(nodeId);
  await broker.register({ nodeId, token: oldToken, agentVersion: "test", protocolVersion: 1 });
  const pending = broker.dispatch(nodeId, "bird.apply", {}, 2000);
  const task = await broker.poll(nodeId, oldToken, 1000);
  const installToken = await broker.issueToken(nodeId, { preserveExisting: true });
  const anotherInstallToken = await broker.issueToken(nodeId, { preserveExisting: true });
  assert.equal(broker.authenticate(nodeId, oldToken), true);
  assert.equal(broker.status(nodeId).connected, true);
  broker.result({ taskId: task.taskId, nodeId, ok: true }, oldToken);
  assert.equal((await pending).ok, true);
  const reloaded = new AgentBroker({ database });
  await reloaded.initialize();
  for (const token of [oldToken, installToken, anotherInstallToken]) assert.equal(reloaded.authenticate(nodeId, token), true);
  const persisted = JSON.stringify(await database.readState("agent_credentials"));
  for (const token of [oldToken, installToken, anotherInstallToken]) assert.equal(persisted.includes(token), false);
  await reloaded.revoke(nodeId);
  for (const token of [oldToken, installToken, anotherInstallToken]) assert.equal(reloaded.authenticate(nodeId, token), false);
  const newToken = await reloaded.issueToken(nodeId, { preserveExisting: true });
  const extraToken = await reloaded.issueToken(nodeId, { preserveExisting: true });
  const rotatedToken = await reloaded.rotateToken(nodeId);
  for (const token of [oldToken, newToken, extraToken]) assert.equal(reloaded.authenticate(nodeId, token), false);
  assert.equal(reloaded.authenticate(nodeId, rotatedToken), true);
});

test("rotating Agent credentials closes old polls and cancels tasks before delivering new work", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const oldToken = await broker.issueToken("rotated_agent");
  await broker.register({ nodeId: "rotated_agent", token: oldToken, agentVersion: "test", protocolVersion: 1 });
  const inFlight = broker.dispatch("rotated_agent", "bird.apply", {}, 2000);
  const delivered = await broker.poll("rotated_agent", oldToken, 1000);
  const queued = broker.dispatch("rotated_agent", "bird.apply", {}, 2000);
  const nextToken = await broker.rotateToken("rotated_agent");
  assert.equal((await inFlight).code, "AGENT_CREDENTIAL_CHANGED");
  assert.equal((await queued).code, "AGENT_CREDENTIAL_CHANGED");
  assert.equal(broker.status("rotated_agent"), null);
  assert.equal(broker.authenticate("rotated_agent", oldToken), false);
  broker.requeue(delivered);
  const oldPoll = broker.poll("rotated_agent", nextToken, 1000);
  const thirdToken = await broker.rotateToken("rotated_agent");
  assert.equal(await oldPoll, null);
  const fresh = broker.dispatch("rotated_agent", "bird.apply", { config: "fresh" }, 2000);
  const task = await broker.poll("rotated_agent", thirdToken, 1000);
  assert.equal(task.params.config, "fresh");
  broker.result({ taskId: task.taskId, nodeId: task.nodeId, ok: true }, thirdToken);
  assert.equal((await fresh).ok, true);
});

test("Agent broker accepts structured source-policy rule tasks", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("route_agent");
  await broker.register({ nodeId: "route_agent", token, agentVersion: "test", protocolVersion: 1, capabilities: ["network.ip_rules"] });
  const pending = broker.dispatch("route_agent", "network.ip_rules", {
    removeRules: [],
    rules: [{ priority: 10000, source: "192.0.2.0/24", table: 200 }],
  }, 2000);
  const task = await broker.poll("route_agent", token, 1000);
  assert.equal(task?.method, "network.ip_rules");
  broker.result({ taskId: task.taskId, nodeId: task.nodeId, ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await pending).ok, true);
});

test("Agent broker bounds background status work and prioritizes control tasks", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("priority_agent");
  await broker.register({ nodeId: "priority_agent", token, agentVersion: "test", protocolVersion: 1 });

  const background = Array.from({ length: 8 }, (_, index) => broker.dispatch(
    "priority_agent",
    "bird.inspect",
    { node: index },
    2000,
  ));
  const dropped = await broker.dispatch("priority_agent", "system.interfaces", {}, 2000);
  assert.equal(dropped.code, "TASK_DEDUPED");

  const control = broker.dispatch("priority_agent", "bird.apply", { config: "candidate" }, 2000);
  const task = await broker.poll("priority_agent", token, 1000);
  assert.equal(task?.method, "bird.apply");
  broker.result({ taskId: task.taskId, nodeId: task.nodeId, ok: true, stdout: "applied", stderr: "" }, token);
  assert.equal((await control).ok, true);

  for (const pending of background) {
    const queued = await broker.poll("priority_agent", token, 1000);
    assert.equal(queued?.method, "bird.inspect");
    broker.result({ taskId: queued.taskId, nodeId: queued.nodeId, ok: true, stdout: "", stderr: "" }, token);
    assert.equal((await pending).ok, true);
  }
});

test("Agent broker removes expired queued tasks before admitting new work", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("expiry_agent");
  await broker.register({ nodeId: "expiry_agent", token, agentVersion: "test", protocolVersion: 1 });

  const expired = broker.dispatch("expiry_agent", "bird.inspect", { request: "old" }, 250);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const control = broker.dispatch("expiry_agent", "bird.validate", { config: "current" }, 2000);
  const task = await broker.poll("expiry_agent", token, 1000);
  assert.equal(task?.method, "bird.validate");
  broker.result({ taskId: task.taskId, nodeId: task.nodeId, ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await control).ok, true);
  assert.equal((await expired).code, "AGENT_TIMEOUT");
});

test("Agent broker removes an aborted long-poll waiter and requeues the next task", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("abort_agent");
  await broker.register({ nodeId: "abort_agent", token, agentVersion: "test", protocolVersion: 1 });
  const controller = new AbortController();
  const waiter = broker.poll("abort_agent", token, 5000, controller.signal);
  controller.abort();
  assert.equal(await waiter, null);

  const pending = broker.dispatch("abort_agent", "bird.validate", { config: "next" }, 2000);
  const task = await broker.poll("abort_agent", token, 1000);
  assert.equal(task?.method, "bird.validate");
  broker.result({ taskId: task.taskId, nodeId: task.nodeId, ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await pending).ok, true);
});

test("an already aborted Agent poll leaves queued work for the next connection", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("aborted_queue_agent");
  await broker.register({ nodeId: "aborted_queue_agent", token, agentVersion: "test", protocolVersion: 1 });
  const pending = broker.dispatch("aborted_queue_agent", "bird.apply", { config: "next" }, 2000);
  assert.equal(await broker.poll("aborted_queue_agent", token, 1000, AbortSignal.abort()), null);
  const task = await broker.poll("aborted_queue_agent", token, 1000);
  assert.equal(task?.params.config, "next");
  broker.result({ taskId: task.taskId, nodeId: task.nodeId, ok: true }, token);
  assert.equal((await pending).ok, true);
});

test("Agent broker runs batch upgrades strictly one node at a time", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const tokenA = await broker.issueToken("batch_a");
  const tokenB = await broker.issueToken("batch_b");
  await broker.register({ nodeId: "batch_a", token: tokenA, agentVersion: "old", protocolVersion: 1, architecture: "amd64" });
  await broker.register({ nodeId: "batch_b", token: tokenB, agentVersion: "old", protocolVersion: 1, architecture: "amd64" });

  const job = broker.startBatchUpgrade([
    { nodeId: "batch_a", params: { url: "https://controller/agent-a", sha256: "a", version: "new" } },
    { nodeId: "batch_b", params: { url: "https://controller/agent-b", sha256: "b", version: "new" } },
  ]);
  assert.equal(job.status, "running");
  const first = await broker.poll("batch_a", tokenA, 1000);
  assert.equal(first?.method, "agent.self_upgrade");
  assert.equal(broker.batchUpgradeStatus()?.items[0]?.status, "running");
  assert.equal(broker.batchUpgradeStatus()?.items[1]?.status, "pending");

  broker.result({ taskId: first.taskId, nodeId: "batch_a", ok: true, stdout: "", stderr: "", result: { version: "new" } }, tokenA);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(broker.batchUpgradeStatus().items[0].status, "verifying");
  assert.equal(broker.pendingTasks("batch_b").length, 0);
  await broker.register({ nodeId: "batch_a", token: tokenA, agentVersion: "new", protocolVersion: 1, architecture: "amd64" });
  const second = await broker.poll("batch_b", tokenB, 1000);
  assert.equal(second?.method, "agent.self_upgrade");
  assert.equal(broker.batchUpgradeStatus()?.currentNodeId, "batch_b");
  broker.result({ taskId: second.taskId, nodeId: "batch_b", ok: true, stdout: "", stderr: "" }, tokenB);
  await broker.register({ nodeId: "batch_b", token: tokenB, agentVersion: "new", protocolVersion: 1, architecture: "amd64" });

  for (let attempt = 0; attempt < 20 && broker.batchUpgradeStatus()?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const completed = broker.batchUpgradeStatus();
  assert.equal(completed?.status, "completed");
  assert.deepEqual(completed?.items.map((item) => item.status), ["success", "success"]);
});

test("Agent broker skips offline nodes and continues batch upgrades", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("batch_online");
  await broker.register({ nodeId: "batch_online", token, agentVersion: "old", protocolVersion: 1 });
  const job = broker.startBatchUpgrade([
    { nodeId: "batch_offline", params: {} },
    { nodeId: "batch_online", params: { url: "https://controller/agent", sha256: "a", version: "new" } },
  ]);
  assert.equal(job.items[0]?.status, "skipped");
  const task = await broker.poll("batch_online", token, 1000);
  assert.equal(task?.method, "agent.self_upgrade");
  broker.result({ taskId: task.taskId, nodeId: "batch_online", ok: true, stdout: "", stderr: "" }, token);
  await broker.register({ nodeId: "batch_online", token, agentVersion: "new", protocolVersion: 1 });
  for (let attempt = 0; attempt < 20 && broker.batchUpgradeStatus()?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const completed = broker.batchUpgradeStatus();
  assert.deepEqual(completed?.items.map((item) => item.status), ["skipped", "success"]);
});

test("Agent broker rejects a second running batch upgrade", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("batch_busy");
  await broker.register({ nodeId: "batch_busy", token, agentVersion: "old", protocolVersion: 1 });
  assert.equal(broker.beginSingleUpgrade(), true);
  assert.equal(broker.beginSingleUpgrade(), false);
  assert.throws(() => broker.startBatchUpgrade([{ nodeId: "batch_busy", params: {} }]), /已有 Agent 批量升级任务正在执行/);
  broker.endSingleUpgrade();
  broker.startBatchUpgrade([{ nodeId: "batch_busy", params: { url: "https://controller/agent", sha256: "a", version: "new" } }]);
  assert.equal(broker.beginSingleUpgrade(), false);
  assert.throws(
    () => broker.startBatchUpgrade([{ nodeId: "batch_busy", params: {} }]),
    (error) => error?.code === "BATCH_UPGRADE_RUNNING",
  );
  const task = await broker.poll("batch_busy", token, 1000);
  broker.result({ taskId: task.taskId, nodeId: "batch_busy", ok: true, stdout: "", stderr: "" }, token);
  await broker.register({ nodeId: "batch_busy", token, agentVersion: "new", protocolVersion: 1 });
});

test("Agent broker serializes state-changing tasks and lets reads pass a busy node", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("serial_agent");
  await broker.register({ nodeId: "serial_agent", token, agentVersion: "test", protocolVersion: 1 });

  const first = broker.dispatch("serial_agent", "bird.stage", { config: "first" }, 2000);
  const delivered = await broker.poll("serial_agent", token, 1000);
  assert.equal(delivered?.method, "bird.stage");

  const second = broker.dispatch("serial_agent", "bird.apply", { config: "second" }, 2000);
  const read = broker.dispatch("serial_agent", "bird.inspect", {}, 2000);
  const readTask = await broker.poll("serial_agent", token, 1000);
  assert.equal(readTask?.method, "bird.inspect");

  // The second mutation stays queued until the first mutation completes.
  // Wakeup is event-driven; no speculative long poll should receive it early.
  const queuedMutation = broker.dispatch("serial_agent", "bird.stage", { config: "third" }, 2000);
  broker.result({ taskId: readTask.taskId, nodeId: "serial_agent", ok: true, stdout: "", stderr: "" }, token);
  broker.result({ taskId: delivered.taskId, nodeId: "serial_agent", ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await first).ok, true);

  const mutation = await broker.poll("serial_agent", token, 1000);
  assert.equal(mutation?.method, "bird.apply");
  broker.result({ taskId: mutation.taskId, nodeId: "serial_agent", ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await second).ok, true);
  const third = await broker.poll("serial_agent", token, 1000);
  assert.equal(third?.method, "bird.stage");
  broker.result({ taskId: third.taskId, nodeId: "serial_agent", ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await queuedMutation).ok, true);
  assert.equal((await read).ok, true);
});

test("Agent broker cancellation removes queued and in-flight tasks without delivering them later", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("cancel_agent");
  await broker.register({ nodeId: "cancel_agent", token, agentVersion: "test", protocolVersion: 1 });

  const queuedController = new AbortController();
  const queued = broker.dispatch("cancel_agent", "bird.apply", { config: "queued" }, 2000, { signal: queuedController.signal });
  queuedController.abort();
  assert.equal((await queued).code, "TASK_CANCELLED");
  const empty = broker.poll("cancel_agent", token, 1000);
  await new Promise(resolve => setTimeout(resolve, 5));
  // The public protocol has no cancel endpoint yet; aborts are the controller
  // side cancellation mechanism. Ensure the long poll itself remains bounded.
  assert.equal(await broker.poll("cancel_agent", token, 30), null);
  broker.cancel("agent_task_queued_cancel");
  assert.equal(await empty, null);

  const inFlight = broker.dispatch("cancel_agent", "bird.stage", { config: "inflight" }, 2000);
  const task = await broker.poll("cancel_agent", token, 1000);
  assert.equal(broker.cancel(task.taskId), true);
  assert.equal((await inFlight).code, "TASK_CANCELLED");
  const afterCancel = broker.poll("cancel_agent", token, 1000);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(await broker.poll("cancel_agent", token, 30), null);
  broker.cancel("agent_task_after_cancel");
  assert.equal(await afterCancel, null);
});

test('Agent broker accepts a late result as an acknowledgement after timeout', async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("late_agent");
  await broker.register({ nodeId: "late_agent", token, agentVersion: "test", protocolVersion: 1 });
  // Keep the process alive for the timeout window in this isolated test.
  const keepAlive = setTimeout(() => {}, 1000);
  // Hold the node's exclusive slot with a harmless task so the read remains
  // deterministically queued while its deadline expires.
  const blocker = broker.dispatch("late_agent", "bird.apply", {}, 1000);
  const blockingTask = await broker.poll("late_agent", token, 1000);
  assert.ok(blockingTask);
  const pending = broker.dispatch("late_agent", "bird.inspect", {}, 250);
  const expiredTaskId = broker.pendingTasks("late_agent").find(task => task.method === "bird.inspect")?.taskId;
  assert.ok(expiredTaskId);
  assert.equal((await pending).code, "AGENT_TIMEOUT");
  broker.result({ taskId: blockingTask.taskId, nodeId: "late_agent", ok: true, stdout: "", stderr: "" }, token);
  assert.equal((await blocker).ok, true);
  clearTimeout(keepAlive);
  // A late upload must not throw or resolve a second caller.
  // The expired task is not redelivered; an Agent acknowledgement is still
  // accepted harmlessly if the controller already moved on.
  broker.result({ taskId: expiredTaskId, nodeId: "late_agent", ok: true, stdout: "late", stderr: "" }, token);
  assert.equal(await broker.poll("late_agent", token, 50), null);
});

test('Agent broker exposes bounded task lifecycle metrics', async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("metrics_agent");
  await broker.register({ nodeId: "metrics_agent", token, agentVersion: "test", protocolVersion: 1 });
  const pending = broker.dispatch("metrics_agent", "system.info", {}, 1000);
  const task = await broker.poll("metrics_agent", token, 1000);
  broker.result({ taskId: task.taskId, nodeId: "metrics_agent", ok: true }, token);
  await pending;
  const stats = broker.stats();
  assert.equal(stats.pending, 0);
  assert.equal(stats.queued, 0);
  assert.equal(stats.byMethod["system.info"].dispatched, 1);
  assert.equal(stats.byMethod["system.info"].completed, 1);
});

test("Agent broker rejects a task when the registered Agent does not advertise that capability", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("legacy_cap_agent");
  await broker.register({ nodeId: "legacy_cap_agent", token, agentVersion: "old", protocolVersion: 1, capabilities: ["bird.inspect"] });
  const result = await broker.dispatch("legacy_cap_agent", "bird.stage", {}, 1000);
  assert.equal(result.code, "AGENT_UPGRADE_REQUIRED");
});

test("Agent broker blocks tasks while an upgraded Agent is restarting", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("restart_agent");
  await broker.register({ nodeId: "restart_agent", token, agentVersion: "old", protocolVersion: 1, capabilities: ["agent.self_upgrade", "bird.inspect"] });
  const upgrade = broker.dispatch("restart_agent", "agent.self_upgrade", {}, 2000);
  const task = await broker.poll("restart_agent", token, 1000);
  broker.result({ taskId: task.taskId, nodeId: "restart_agent", ok: true }, token);
  assert.equal((await upgrade).ok, true);
  assert.equal(broker.status("restart_agent")?.connected, false);
  const blocked = await broker.dispatch("restart_agent", "bird.inspect", {}, 1000);
  assert.equal(blocked.code, "AGENT_RESTARTING");
  await broker.register({ nodeId: "restart_agent", token, agentVersion: "new", protocolVersion: 1, capabilities: ["agent.self_upgrade", "bird.inspect"] });
  assert.equal(broker.status("restart_agent")?.connected, true);
});

test("Agent batch upgrade records precomputed skip reasons without dispatching", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("same_version_agent");
  await broker.register({ nodeId: "same_version_agent", token, agentVersion: "new", protocolVersion: 1 });
  const job = broker.startBatchUpgrade([{ nodeId: "same_version_agent", params: {}, skipReason: "已是最新版本 new" }]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const completed = broker.batchUpgradeStatus();
  assert.equal(completed?.items[0]?.status, "skipped");
  assert.match(completed?.items[0]?.error ?? "", /已是最新版本/);
  assert.equal(await broker.poll("same_version_agent", token, 30), null);
  assert.equal(job.items[0]?.nodeId, "same_version_agent");
});

async function connectedBroker(nodeId) {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken(nodeId);
  await broker.register({ nodeId, token, agentVersion: "test", protocolVersion: 1 });
  return { broker, token };
}

test("waiting polls cannot take a second mutation, even when there are no reads", async () => {
  const nodeId = "single_writer";
  const { broker, token } = await connectedBroker(nodeId);
  const stage = broker.dispatch(nodeId, "bird.stage", {}, 3000);
  const first = await broker.poll(nodeId, token);
  const waiter = broker.poll(nodeId, token, 1000);
  const apply = broker.dispatch(nodeId, "bird.apply", {}, 3000);
  assert.deepEqual(broker.pendingTasks(nodeId).map(task => task.delivered), [true, false]);
  const read = broker.dispatch(nodeId, "bird.inspect", {}, 3000);
  const inspection = await waiter;
  assert.equal(inspection.method, "bird.inspect");
  const waitingWriter = broker.poll(nodeId, token, 1000);
  broker.result({ nodeId, taskId: inspection.taskId, ok: true }, token);
  assert.equal(broker.stats().queued, 1);
  broker.result({ nodeId, taskId: first.taskId, ok: true }, token);
  const second = await waitingWriter;
  assert.equal(second.method, "bird.apply");
  broker.result({ nodeId, taskId: second.taskId, ok: true }, token);
  assert.ok((await Promise.all([stage, read, apply])).every(result => result.ok));
  assert.equal(broker.stats().pending, 0);
});

test("timeouts release queued payloads immediately and count once globally and by method", async t => {
  const nodeId = "idle_agent";
  const { broker, token } = await connectedBroker(nodeId);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const pending = broker.dispatch(nodeId, "bird.stage", { config: "queued" }, 300);
  t.mock.timers.tick(300);
  const expired = await pending;
  assert.equal(expired.code, "AGENT_TIMEOUT");
  assert.equal(broker.stats().pending, 0);
  assert.equal(broker.stats().queued, 0);
  assert.equal(broker.stats().timeouts, 1);
  assert.equal(broker.stats().byMethod["bird.stage"].timeout, 1);
  broker.result({ nodeId, taskId: expired.taskId, ok: true }, token);
  assert.equal(broker.stats().lateResults, 1);
});

test("requeue is idempotent and results for undelivered tasks cannot commit them", async () => {
  const nodeId = "redelivery";
  const { broker, token } = await connectedBroker(nodeId);
  const pending = broker.dispatch(nodeId, "bird.apply", {}, 3000);
  const task = await broker.poll(nodeId, token);
  broker.requeue(task);
  broker.requeue(task);
  assert.equal(broker.stats().queued, 1);
  broker.result({ nodeId, taskId: task.taskId, ok: true }, token);
  assert.equal(broker.stats().pending, 1);
  const redelivered = await broker.poll(nodeId, token, 500);
  assert.equal(redelivered.taskId, task.taskId);
  broker.result({ nodeId, taskId: task.taskId, ok: true, stdout: "current" }, token);
  assert.equal((await pending).stdout, "current");
  assert.equal(broker.stats().queued, 0);
});

test("an expired writer wakes an already waiting poll and drops its late acknowledgement", async t => {
  const nodeId = "writer_deadline";
  const { broker, token } = await connectedBroker(nodeId);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const first = broker.dispatch(nodeId, "bird.stage", {}, 300);
  const staged = await broker.poll(nodeId, token);
  const next = broker.dispatch(nodeId, "bird.rollback", {}, 1500);
  const waiting = broker.poll(nodeId, token, 1000);
  assert.equal(broker.stats().queued, 1);
  t.mock.timers.tick(300);
  assert.equal((await first).code, "AGENT_TIMEOUT");
  const rollback = await waiting;
  assert.equal(rollback.method, "bird.rollback");
  broker.result({ nodeId, taskId: staged.taskId, ok: true }, token);
  assert.equal(broker.stats().lateResults, 1);
  assert.equal(broker.stats().pending, 1);
  broker.result({ nodeId, taskId: rollback.taskId, ok: true }, token);
  assert.equal((await next).ok, true);
});

test("completing a self-upgrade releases queued callers until registration resumes", async () => {
  const nodeId = "restarting";
  const { broker, token } = await connectedBroker(nodeId);
  const upgrade = broker.dispatch(nodeId, "agent.self_upgrade", {}, 2000);
  const upgrading = await broker.poll(nodeId, token);
  const queued = broker.dispatch(nodeId, "bird.stage", {}, 2000);
  const waiting = broker.poll(nodeId, token, 1000);
  broker.result({ nodeId, taskId: upgrading.taskId, ok: true }, token);
  assert.equal((await upgrade).ok, true);
  assert.equal(await waiting, null);
  assert.equal((await queued).code, "AGENT_RESTARTING");
  assert.equal(broker.stats().pending, 0);
});

test("re-registration invalidates queued and interrupted upgrade deliveries but leaves unrelated reads alone", async () => {
  const nodeId = "new_registration";
  const { broker, token } = await connectedBroker(nodeId);
  const register = architecture => broker.register({ nodeId, token, agentVersion: "new", protocolVersion: 1, architecture });
  const queued = broker.dispatch(nodeId, "agent.self_upgrade", {}, 2000);
  const read = broker.dispatch(nodeId, "bird.inspect", {}, 2000);
  await register("arm64");
  assert.equal((await queued).code, "AGENT_REGISTRATION_CHANGED");
  const inspection = await broker.poll(nodeId, token, 1000);
  assert.equal(inspection.method, "bird.inspect");
  broker.result({ nodeId, taskId: inspection.taskId, ok: true }, token);
  assert.ok((await read).ok);
  const interrupted = broker.dispatch(nodeId, "agent.self_upgrade", {}, 2000);
  const unsent = await broker.poll(nodeId, token, 1000);
  await register("mips");
  broker.requeue(unsent);
  assert.equal((await interrupted).code, "AGENT_REGISTRATION_CHANGED");
  assert.equal(broker.stats().pending, 0);

  const finishing = broker.dispatch(nodeId, "agent.self_upgrade", {}, 2000);
  const sent = await broker.poll(nodeId, token, 1000);
  await register("amd64");
  assert.equal(broker.stats().pending, 1);
  broker.result({ nodeId, taskId: sent.taskId, ok: true }, token);
  assert.ok((await finishing).ok);
  assert.equal(broker.status(nodeId).connected, true);
  assert.equal(broker.stats().pending, 0);
});

test("closing the broker releases idle polls and pending reads without accepting new work", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const register = async nodeId => {
    const token = await broker.issueToken(nodeId);
    await broker.register({ nodeId, token, agentVersion: "test", protocolVersion: 1 });
    return token;
  };
  const idleToken = await register("idle");
  const busyToken = await register("busy");
  const waiting = broker.poll("idle", idleToken);
  const read = broker.dispatch("busy", "bird.inspect", {}, 25000);
  const delivered = await broker.poll("busy", busyToken);
  const queued = broker.dispatch("busy", "bird.routes", {}, 25000);
  broker.close();
  broker.close();
  assert.equal(await waiting, null);
  assert.equal((await read).taskId, delivered.taskId);
  for (const result of [await read, await queued, await broker.dispatch("busy", "bird.inspect", {}, 25000)]) {
    assert.equal(result.code, "CONTROLLER_STOPPING");
    assert.equal(result.ok, false);
  }
  assert.equal(await broker.poll("busy", busyToken), null);
  assert.equal(broker.stats().pending, 0);
  assert.equal(broker.stats().timeouts, 0);
});

test("missing version after replacement is unconfirmed and stops the batch before the next node", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const nodeId = "no_version";
  const token = await broker.issueToken(nodeId);
  await broker.register({ nodeId, token, agentVersion: "old", protocolVersion: 1, architecture: "amd64" });
  const later = "not_started";
  const secondToken = await broker.issueToken(later);
  await broker.register({ nodeId: later, token: secondToken, agentVersion: "old", protocolVersion: 1, architecture: "amd64" });
  broker.startBatchUpgrade([nodeId, later].map(id => ({ nodeId: id, params: { version: "new" } })));
  const task = await broker.poll(nodeId, token, 1000);
  assert.equal(task?.method, "agent.self_upgrade");
  broker.result({ taskId: task.taskId, nodeId, ok: true, stdout: "", stderr: "" }, token);
  await broker.register({ nodeId, token, protocolVersion: 1, architecture: "amd64" });
  await new Promise(resolve => setImmediate(resolve));
  const report = broker.batchUpgradeStatus();
  assert.equal(report.status, "completed");
  assert.equal(report.items[0].status, "unconfirmed");
  assert.equal(report.items[0].runningVersion, null);
  assert.match(report.items[0].error, /版本未知/);
  assert.equal(report.items[1].skipKind, "not_started");
  assert.equal(broker.pendingTasks(later).length, 0);
});
