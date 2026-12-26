import test from "node:test";
import assert from "node:assert/strict";
import { DeploymentCoordinator } from "../src/deployment-coordinator.js";
import { MemoryDatabase } from "../src/database.js";
import { AgentBroker } from "../src/agent-broker.js";

function setup() {
  const database = new MemoryDatabase();
  const coordinator = new DeploymentCoordinator(database, async () => false);
  const broker = new AgentBroker({ database, withUpgradeLock: coordinator.withRuntimeLock });
  return { coordinator, broker };
}

test("a deletion waiting on its node leaves the global lock and unrelated nodes available", async () => {
  const { coordinator, broker } = setup();
  const gate = Promise.withResolvers();
  const ran = [];
  const preview = coordinator.withRuntimeLock("one", () => gate.promise);
  const deletion = coordinator.withDeploymentLock(() => coordinator.withNodeOperationLock("one", () => ran.push("delete")), {
    waitForActive: true, waitForNode: "one",
  });
  const busy = { code: "TASK_BUSY", status: 409 };
  await assert.rejects(coordinator.withRuntimeLock("one", () => assert.fail()), busy);
  await assert.rejects(broker.dispatch("one", "agent.self_upgrade"), busy);
  assert.equal(broker.stats().pending, 0);
  assert.equal(coordinator.locked, false);
  await coordinator.withDeploymentLock(() => coordinator.withNodeOperationLock("two", () => ran.push("update")));
  assert.deepEqual(ran, ["update"]);
  gate.resolve();
  await Promise.all([preview, deletion]);
  assert.deepEqual(ran, ["update", "delete"]);
});

test("shutdown drains active work, rejects new writes and rechecks waiting writers", async () => {
  const { coordinator } = setup();
  const gate = Promise.withResolvers();
  let closed = false;
  const commit = coordinator.withDeploymentLock(async () => {
    await gate.promise;
    return coordinator.withNodeOperationLock("one", () => "committed");
  });
  const waiting = coordinator.withDeploymentLock(() => assert.fail("queued request ran while closing"), { waitForActive: true });
  const drain = coordinator.drain().then(() => { closed = true; });
  await assert.rejects(coordinator.withRuntimeLock("two", () => 1), { status: 503 });
  await assert.rejects(coordinator.withDeploymentLock(() => 1), { status: 503 });
  assert.equal(closed, false);
  gate.resolve();
  assert.equal(await commit, "committed");
  await assert.rejects(waiting, { status: 503 });
  await drain;
  assert.equal(closed, true);
  assert.equal(coordinator.locked, false);
});

test("only recovery can acquire the commit lock while a journal is pending", async () => {
  const { coordinator } = setup();
  coordinator.recoveryState = "pending";
  assert.equal(coordinator.locked, true);
  await assert.rejects(coordinator.withRuntimeLock("one", () => 1), { status: 503 });
  await assert.rejects(coordinator.withDeploymentLock(() => 1), { status: 503 });
  assert.equal(await coordinator.withDeploymentLock(
    () => coordinator.withNodeOperationLock("one", () => "recovered"),
    { allowPendingJournal: true },
  ), "recovered");
  coordinator.recoveryState = "idle";
  assert.equal(await coordinator.withRuntimeLock("one", () => 7), 7);
});

test("the coordinator publishes its writer gate before a synchronous recovery callback can reenter", async () => {
  const database = { withLock: async (_name, run) => run() };
  const coordinator = new DeploymentCoordinator(database, async () => false);
  await coordinator.withDeploymentLock(async () => {
    assert.equal(coordinator.locked, true);
    await assert.rejects(coordinator.withDeploymentLock(() => assert.fail("reentered")), { status: 409 });
  }, { allowPendingJournal: true });
  assert.equal(coordinator.locked, false);
});
