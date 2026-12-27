import { createDeploymentRecoveryRunner } from "../src/deployment-recovery.js";
import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import test from "node:test";
import assert from "node:assert/strict";
import { setupResourceApi } from "./helpers/resource-api.js";
import { readDeploymentJournal } from "../src/deployment-journal.js";

function change(draft) {
  draft.nodes[0].name = "Updated";
  return draft.nodes[0].name;
}

for (const committed of [true, false]) {
  test(`ambiguous inventory write resolves via the atomic journal (actually committed: ${committed})`, async t => {
    const { database, store, calls, deploymentService } = await setupResourceApi(t);
    const read = database.readState.bind(database);
    const replace = database.replaceState.bind(database);
    let lost = false;
    t.mock.method(database, "replaceState", async (key, ...args) => {
      if (key !== "inventory" || lost) return replace(key, ...args);
      if (committed) await replace(key, ...args);
      lost = true;
      throw new Error("lost write response");
    });
    let checked = false;
    t.mock.method(database, "readState", async (key) => {
      if (lost && !checked && key === "inventory") {
        checked = true;
        throw new Error("database unreachable");
      }
      return read(key);
    });
    await assert.rejects(deploymentService.mutateAndApply(change, ["one"]), error => {
      assert.equal(error.code, "COMMIT_OUTCOME_UNKNOWN");
      assert.equal(error.deployment.nodeResults[0].status, "unknown");
      assert.equal(error.deployment.rollback.attempted, false);
      return true;
    });
    assert.equal((await deploymentService.readJournal()).active.direction, committed ? "forward" : "rollback");
    assert.deepEqual(calls.map(c => c.method), ["bird.stage", "bird.apply"]);
    await assert.rejects(deploymentService.mutateAndApply(change, ["one"]), { status: 503 });
    calls.length = 0;
    await deploymentService.recover();
    assert.deepEqual(calls.map(c => c.method), committed ? [] : ["bird.stage", "bird.apply"]);
    assert.equal((await store.read()).nodes[0].name, committed ? "Updated" : "one");
    assert.equal((await deploymentService.readJournal()).active, null);
  });
}

test("a throwing rollback cannot strand earlier nodes or mask the primary failure", async t => {
  const { calls, failures, deploymentService, store } = await setupResourceApi(t);
  const before = await store.read();
  failures.set("two:bird.apply", { ok: false, code: "AGENT_TIMEOUT", stdout: "", stderr: "reload outcome unknown" });
  failures.set("two:bird.rollback", () => { throw new Error("rollback unavailable"); });
  await assert.rejects(deploymentService.mutateAndApply(change, ["one", "two"]), error => {
    assert.equal(error.message, "reload outcome unknown");
    assert.equal(error.code, "AGENT_TIMEOUT");
    assert.equal(error.deployment.rollback.succeeded, false);
    const [one, two] = error.deployment.nodeResults;
    assert.equal(one.status, "rolled_back");
    assert.equal(one.configRollback, "confirmed");
    assert.equal(two.configRollback, "unknown");
    assert.equal(two.status, "unknown");
    assert.match(two.error, /rollback unavailable/);
    return true;
  });
  assert.deepEqual(calls.filter(c => c.method === "bird.rollback").map(c => c.nodeId), ["two", "one"]);
  const journal = (await deploymentService.readJournal()).active;
  assert.equal(journal.direction, "rollback");
  assert.deepEqual(journal.pendingRollbackNodeIds, ["two"]);
  assert.deepEqual(await store.read(), before);
  assert.ok(calls.every(c => c.params.deploymentId === journal.id));
  failures.clear();
  calls.length = 0;
  await deploymentService.recover();
  assert.deepEqual(calls.map(call => call.nodeId), ["two", "two"]);
  assert.equal((await deploymentService.readJournal()).active, null);
});

test("a refused switch cannot restore the previous deployment's backups", async t => {
  const { calls, failures, deploymentService } = await setupResourceApi(t);
  failures.set("two:bird.apply", { ok: false, code: "APPLY_NOT_STARTED", stdout: "", stderr: "stale candidate" });
  await assert.rejects(deploymentService.mutateAndApply(change, ["one", "two"]), error => {
    assert.match(error.message, /stale candidate/);
    const [a, b] = error.deployment.nodeResults;
    assert.equal(a.write, "confirmed");
    assert.equal(a.configRollback, "confirmed");
    assert.equal(b.preflight, "passed");
    assert.equal(b.write, "not_started");
    assert.equal(b.configRollback, undefined);
    return true;
  });
  assert.deepEqual(calls.filter(c => c.method === "bird.rollback").map(c => c.nodeId), ["one"]);
  assert.equal((await deploymentService.readJournal()).active, null);
});

test("node locks span preflight, hooks, database commit, rollback and recovery", async t => {
  const { coordinator, failures, store, deploymentService } = await setupResourceApi(t);
  const held = [];
  const verify = async phase => {
    held.push(phase);
    for (const id of ["one", "two"]) {
      await assert.rejects(coordinator.withRuntimeLock(id, () => 1), { code: "TASK_BUSY" });
    }
  };
  failures.set("two:bird.stage", () => verify("stage"));
  failures.set("one:bird.apply", () => verify("apply"));
  failures.set("one:bird.rollback", () => verify("rollback"));
  t.mock.method(store, "replace", async () => {
    await verify("commit");
    throw new Error("commit rejected");
  });
  await assert.rejects(deploymentService.mutateAndApply(change, ["two", "one", "two"], {
    apply: async () => verify("hook"),
    rollback: async () => verify("undo"),
  }), /commit rejected/);
  assert.deepEqual(held, ["stage", "hook", "apply", "hook", "commit", "rollback", "undo", "undo"]);
  assert.equal((await deploymentService.readJournal()).active, null);
  assert.equal(await coordinator.withRuntimeLock("two", () => 1), 1);
  const before = await store.read();
  const after = structuredClone(before);
  change(after);
  const journal = await deploymentService.beginJournal(before, after, ["two", "one"]);
  assert.deepEqual(journal.lockedNodeIds, ["one", "two"]);
  await deploymentService.setJournalDirection(journal, "rollback");
  held.length = 0;
  await deploymentService.recover();
  assert.deepEqual(held, ["stage", "apply"]);
});

test("read recovery journals strictly, including the direction that is not being replayed", async t => {
  const { store, deploymentService } = await setupResourceApi(t);
  const current = await store.read();
  const journal = { version: 1, active: await deploymentService.beginJournal(current, current, ["one"]) };
  journal.active.forwardTargets[0].config = "legacy main";
  assert.equal(readDeploymentJournal(journal).active.forwardTargets[0].config.main, "legacy main");
  for (const modify of [
    active => { active.rollbackTargets = []; },
    active => { active.rollbackPreparedNodeIds = ["two"]; },
    active => { active.rollbackPreparedNodeIds = ["one", "one"]; },
    active => { active.rollbackPreparedNodeIds = true; },
    active => { active.resync = "yes"; },
    active => { active.pendingRollbackNodeIds = ["one"]; },
    active => { active.direction = "rollback"; active.pendingRollbackNodeIds = ["two"]; },
    active => { active.direction = "rollback"; active.pendingRollbackNodeIds = []; },
    active => { active.forwardTargets[0].node.socketPath = "/tmp/other.ctl"; },
    active => { active.rollbackTargets[0].config.removedResources = ["../unrelated"]; },
    active => { active.rollbackTargets[0].config.resources = [{ relativePath: "define_ID.conf", content: "x" }]; active.rollbackTargets[0].config.removedResources = ["define_ID.conf"]; },
    active => { active.rollbackTargets[0].config.removedResources = ["define_ID.conf", "define_ID.conf"]; },
  ]) {
    const corrupt = JSON.parse(JSON.stringify(journal));
    modify(corrupt.active);
    assert.throws(() => readDeploymentJournal(corrupt), modify.toString());
  }
});

test("forced removal recovers a failed credential revocation while never contacting the forgotten node", async t => {
  let attempts = 0;
  const h = await setupResourceApi(t, {
    revokeAgent: async id => {
      assert.equal(id, "one");
      await assert.rejects(h.coordinator.withRuntimeLock(id, () => true), { code: "TASK_BUSY" });
      if (++attempts === 1) throw new Error("credential store offline");
    },
  });
  const service = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock,
  });
  await assert.rejects(service.decommission("one", true), error => {
    assert.equal(error.cause.message, "credential store offline");
    assert.equal(error.code, "DEPLOYMENT_CLEANUP_PENDING");
    assert.equal(error.status, 503);
    assert.match(error.message, /已提交/);
    assert.equal(error.deployment.applied, true);
    return true;
  });
  const pending = (await h.deploymentService.readJournal()).active;
  assert.deepEqual(pending.lockedNodeIds, ["one"]);
  assert.deepEqual(pending.forwardTargets, []);
  assert.deepEqual(pending.rollbackTargets, []);
  assert.deepEqual((await h.store.read()).nodes.map(node => node.id), ["two"]);
  await h.deploymentService.recover();
  assert.equal(attempts, 2);
  assert.deepEqual(h.calls, []);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("the journal allows forward recovery only after all remote changes have succeeded", async t => {
  const h = await setupResourceApi(t);
  const directions = [];
  const record = async phase => { directions.push([phase, (await h.deploymentService.readJournal()).active.direction]); };
  for (const id of ["one", "two"]) h.failures.set(`${id}:bird.apply`, () => record(id));
  const replace = h.store.replace.bind(h.store);
  t.mock.method(h.store, "replace", async (...args) => {
    await record("committing");
    const state = await replace(...args);
    await record("committed");
    return state;
  });
  await h.deploymentService.mutateAndApply(change, ["one", "two"]);
  assert.deepEqual(directions, [["one", "rollback"], ["two", "rollback"], ["committing", "rollback"], ["committed", "forward"]]);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("live recovery retries failed cleanup after the writer unlocks and remains available for later incidents", async t => {
  const h = await setupResourceApi(t);
  const states = [];
  let running;
  let gate;
  let sleeping;
  const runner = createDeploymentRecoveryRunner({
    pending: false, initialDelayMs: 10,
    onStateChange: state => { states.push(state); h.coordinator.recoveryState = state; },
    recover: () => h.deploymentService.recover(),
    sleep: async ms => { sleeping.resolve(ms); await gate.promise; },
  });
  t.after(() => runner.stop());
  h.coordinator.onRecoveryNeeded = () => { running = runner.run(); };
  for (const id of ["one", "two"]) {
    sleeping = Promise.withResolvers();
    gate = Promise.withResolvers();
    const clear = h.deploymentService.clearJournal.bind(h.deploymentService);
    let attempts = 0;
    const cleanup = t.mock.method(h.deploymentService, "clearJournal", async journal => {
      if (++attempts < 3) throw new Error("cleanup failed");
      return clear(journal);
    });
    await assert.rejects(h.deploymentService.mutateAndApply(draft => {
      draft.nodes.find(node => node.id === id).name += "-updated";
    }, [id]), error => error.code === "DEPLOYMENT_CLEANUP_PENDING" && error.cause?.message === "cleanup failed");
    assert.equal(await sleeping.promise, 10);
    assert.equal(runner.run(), running);
    assert.equal(runner.state, "failed");
    assert.equal((await h.request("GET", "/api/dashboard")).statusCode, 200);
    await assert.rejects(h.coordinator.withRuntimeLock("one", () => {}), { status: 503 });
    await assert.rejects(h.lock(() => {}), { status: 503 });
    gate.resolve();
    await running;
    assert.equal(attempts, 3);
    cleanup.mock.restore();
    assert.equal(h.coordinator.locked, false);
    assert.equal((await h.deploymentService.readJournal()).active, null);
    assert.equal(h.calls.filter(call => call.nodeId === id && call.method === "bird.apply").length, 1);
  }
  assert.deepEqual(states, ["pending", "failed", "pending", "idle", "pending", "failed", "pending", "idle"]);
});

test("stopping recovery interrupts its backoff and never schedules a new replay", async () => {
  let attempts = 0;
  const delayed = Promise.withResolvers();
  const runner = createDeploymentRecoveryRunner({
    pending: true, initialDelayMs: 120_000,
    recover: async () => { attempts++; throw new Error("not ready"); },
    onFailure: () => delayed.resolve(),
  });
  const work = runner.run();
  await delayed.promise;
  runner.stop();
  await work;
  await runner.run();
  assert.equal(attempts, 1);
});

test("matching inventory values from a competing CAS cannot acknowledge the wrong journal", async t => {
  const { database, store } = await setupResourceApi(t);
  const before = await store.read();
  const target = structuredClone(before);
  change(target);
  const paired = await database.readState("deployment_journal");
  await store.replace(before, target);
  await assert.rejects(store.replace(before, target, {
    key: "deployment_journal", expectedRevision: paired.revision, value: { version: 1, active: null },
  }), { code: "STATE_CONFLICT" });
  assert.deepEqual(await database.readState("deployment_journal"), paired);
});

test("a lost successful CAS response confirms both rows without issuing rollback", async t => {
  const { database, deploymentService, calls } = await setupResourceApi(t);
  const replace = database.replaceState.bind(database);
  t.mock.method(database, "replaceState", async (...args) => {
    await replace(...args);
    throw new Error("commit acknowledgement lost");
  });
  const result = await deploymentService.mutateAndApply(change, ["one"]);
  assert.equal(result.deployment.applied, true);
  assert.equal(result.state.nodes[0].name, "Updated");
  assert.equal((await deploymentService.readJournal()).active, null);
  assert.deepEqual(calls.map(call => call.method), ["bird.stage", "bird.apply"]);
});

function confirmStaged({ deploymentId }) {
  return { ok: true, stdout: "", stderr: "", result: { rollbackPrepared: deploymentId } };
}

test("recovery restores the actual first-install snapshot and retries it without generating an empty config", async t => {
  const h = await setupResourceApi(t);
  const before = await h.store.read();
  h.failures.set("new:bird.stage", confirmStaged);
  h.failures.set("new:bird.apply", "lost connection during apply");
  h.failures.set("new:bird.rollback", "still offline");
  await assert.rejects(h.deploymentService.mutateAndApply(draft => {
    draft.nodes.push({ ...draft.nodes[0], id: "new", name: "New", routerId: "192.0.2.3" });
  }, ["new"]), /lost connection during apply/);
  const { active } = await h.deploymentService.readJournal();
  assert.deepEqual(active.rollbackPreparedNodeIds, ["new"]);
  const initial = h.calls.find(call => call.method === "bird.apply");
  h.calls.length = 0;
  await assert.rejects(h.deploymentService.recover(), /still offline/);
  assert.equal((await h.deploymentService.readJournal()).active.id, active.id);
  h.failures.clear();
  await h.deploymentService.recover();
  assert.deepEqual(h.calls.map(call => call.method), ["bird.rollback", "bird.rollback"]);
  assert.deepEqual(h.calls[0].params, initial.params);
  assert.deepEqual(h.calls[1].params, initial.params);
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.deepEqual(await h.store.read(), before);
});

test("a legacy first install cannot prove the previous files when the marker refers to another deployment", async t => {
  const h = await setupResourceApi(t);
  h.failures.set("new:bird.stage", confirmStaged({ deploymentId: "stale" }));
  h.failures.set("new:bird.apply", "lost connection");
  h.failures.set("new:bird.rollback", "still offline");
  await assert.rejects(h.deploymentService.mutateAndApply(draft => {
    draft.nodes.push({ ...draft.nodes[0], id: "new", name: "New", routerId: "192.0.2.3" });
  }, ["new"]), /lost connection/);
  h.calls.length = 0;
  await assert.rejects(h.deploymentService.recover(), /拒绝写入空配置/);
  assert.deepEqual(h.calls, []);
  assert.equal((await h.deploymentService.readJournal()).active.direction, "rollback");
});

test("recovery consults staged markers in reverse order without reapplying files or untouched system rules", async t => {
  const h = await setupResourceApi(t);
  const preview = await h.request("POST", "/api/source-policies/preview", {
    label: "Global mapping", nodeIds: null, groups: [{ egressAddress: "192.0.2.100", sources: ["198.18.10.0/24"] }],
    copyInternalRoutes: false, internalDefineIds: [], enabled: true,
  });
  assert.equal(preview.statusCode, 200, preview.body);
  // If the DB disappears during live rollback, recovery must also handle
  // nodes which were staged but never reached by the forward switch.
  const mutate = h.database.mutateState.bind(h.database);
  const progress = t.mock.method(h.database, "mutateState", (key, initial, update) =>
    mutate(key, initial, async value => {
      const result = await update(value);
      if (result.value?.active?.pendingRollbackNodeIds) throw new Error("progress lost");
      return result;
    }));
  h.failures.set("one:bird.stage", confirmStaged);
  h.failures.set("two:bird.stage", confirmStaged);
  h.failures.set("one:bird.apply", "lost connection");
  h.failures.set("one:bird.rollback", "still offline");
  await assert.rejects(h.deploymentService.mutateAndApply(draft => {
    draft.sourcePolicies.push(preview.json().resource);
  }, ["one", "two"]), /lost connection/);
  const { active } = await h.deploymentService.readJournal();
  progress.mock.restore();
  assert.deepEqual(active.rollbackPreparedNodeIds, ["one", "two"]);
  assert.equal(active.pendingRollbackNodeIds, undefined);
  h.failures.clear();
  h.calls.length = 0;
  h.failures.set("two:bird.rollback", { ok: true, code: "APPLY_NOT_STARTED" });
  await h.deploymentService.recover();
  assert.deepEqual(h.calls.map(({ nodeId, method }) => [nodeId, method]), [
    ["two", "bird.rollback"], ["one", "bird.rollback"], ["one", "network.ip_rules"],
  ]);
  assert.equal(h.calls[1].params.deploymentId, active.id);
  assert.equal(h.calls[1].params.config, active.forwardTargets[0].config.main);
  assert.notEqual(h.calls[1].params.config, active.rollbackTargets[0].config.main);
  assert.ok(h.calls[2].params.removeRules.length);
  assert.deepEqual(h.calls[2].params.rules, []);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("one offline rollback does not strand earlier routers or reapply recovered nodes on retry", async t => {
  const h = await setupResourceApi(t);
  const before = await h.store.read();
  const after = structuredClone(before);
  change(after);
  const plan = await h.deploymentService.beginJournal(before, after, ["one", "two"]);
  await h.deploymentService.setJournalDirection(plan, "rollback");
  h.failures.set("two:bird.stage", "offline");
  await assert.rejects(h.deploymentService.recover(), /offline/);
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method]), [
    ["two", "bird.stage"], ["one", "bird.stage"], ["one", "bird.apply"],
  ]);
  assert.deepEqual((await h.deploymentService.readJournal()).active.pendingRollbackNodeIds, ["two"]);
  h.calls.length = 0;
  h.failures.clear();
  await h.deploymentService.recover();
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method]), [
    ["two", "bird.stage"], ["two", "bird.apply"],
  ]);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("a lost response when recording a rollback journal cannot replay any unstarted legacy switch", async t => {
  const h = await setupResourceApi(t);
  const mutate = h.database.mutateState.bind(h.database);
  const intercept = t.mock.method(h.database, "mutateState", async (key, ...args) => {
    const result = await mutate(key, ...args);
    if (key === "deployment_journal") throw new Error("journal acknowledgement lost");
    return result;
  });
  await assert.rejects(h.deploymentService.mutateAndApply(change, ["one", "two"]), /journal acknowledgement lost/);
  intercept.mock.restore();
  assert.deepEqual(h.calls.map(call => call.method), ["bird.stage", "bird.stage"]);
  const { active } = await h.deploymentService.readJournal();
  assert.equal(active.direction, "rollback");
  assert.equal(active.beforeRevision, h.store.revisionOf(await h.store.read()));
  assert.ok(active.rollbackCursorRevision > 0);
  h.calls.length = 0;
  await h.deploymentService.recover();
  assert.deepEqual(h.calls, []);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("the cursor bounds legacy rollback even when recording pending node IDs failed", async t => {
  const h = await setupResourceApi(t);
  const mutate = h.database.mutateState.bind(h.database);
  const intercept = t.mock.method(h.database, "mutateState", (key, initial, update) =>
    mutate(key, initial, async current => {
      const result = await update(current);
      if (result.value?.active?.pendingRollbackNodeIds) throw new Error("cannot checkpoint pending IDs");
      return result;
    }));
  h.failures.set("one:bird.apply", "lost switch");
  h.failures.set("one:bird.rollback", "offline");
  await assert.rejects(h.deploymentService.mutateAndApply(change, ["one", "two"]), /lost switch/);
  intercept.mock.restore();
  const { active } = await h.deploymentService.readJournal();
  assert.equal(active.pendingRollbackNodeIds, undefined);
  const cursor = await h.database.readState("deployment_cursor");
  assert.deepEqual(cursor.value, { version: 1, id: active.id, count: 1 });
  assert.equal(cursor.revision, active.rollbackCursorRevision + 1);
  h.calls.length = 0;
  h.failures.clear();
  await h.deploymentService.recover();
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method]), [["one", "bird.stage"], ["one", "bird.apply"]]);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("a cursor from another deployment cannot authorize remote recovery", async t => {
  const h = await setupResourceApi(t);
  h.failures.set("one:bird.apply", "lost switch");
  h.failures.set("one:bird.rollback", "offline");
  await assert.rejects(h.deploymentService.mutateAndApply(change, ["one"]), /lost switch/);
  const { active } = await h.deploymentService.readJournal();
  await h.database.mutateState("deployment_cursor", {}, () => ({ value: { version: 1, id: "other", count: 1 } }));
  h.calls.length = 0;
  h.failures.clear();
  await assert.rejects(h.deploymentService.recover(), { status: 503, code: "DEPLOYMENT_CURSOR_INVALID" });
  assert.deepEqual(h.calls, []);
  assert.equal((await h.deploymentService.readJournal()).active.id, active.id);
});

test("live recovery refuses equal contents at a different revision instead of overwriting a later writer", async t => {
  const h = await setupResourceApi(t);
  h.failures.set("one:bird.apply", "reload failed");
  h.failures.set("one:bird.rollback", "offline");
  await assert.rejects(h.deploymentService.mutateAndApply(change, ["one"]), /reload failed/);
  const { active } = await h.deploymentService.readJournal();
  await assert.rejects(h.deploymentService.setJournalDirection(active, "forward"), /只能在库存事务中改变/);
  const state = await h.store.read();
  await h.store.replace(state, state);
  h.calls.length = 0;
  h.failures.clear();
  await assert.rejects(h.deploymentService.recover(), { status: 503, code: "DEPLOYMENT_RECOVERY_CONFLICT" });
  assert.equal((await h.deploymentService.readJournal()).active.id, active.id);
  assert.deepEqual(h.calls, []);
});

test("journal snapshots reject future formats, unowned file deletions and invalid lock or cursor identities", async t => {
  const h = await setupResourceApi(t);
  const before = await h.store.read();
  const active = await h.deploymentService.beginJournal(before, before, ["one"]);
  for (const change of [
    plan => { plan.before.version = 32; },
    plan => { plan.after.version = 32; },
    plan => { plan.forwardTargets[0].config.removedResources = ["define_unowned.conf"]; },
    plan => { plan.rollbackTargets[0].config.removedResources = ["define_unowned.conf"]; },
    plan => { plan.lockedNodeIds = ["unrelated"]; },
    plan => { plan.lockedNodeIds = ["one", "one"]; },
    plan => { plan.beforeRevision = -1; },
    plan => { plan.rollbackCursorRevision = 1; },
  ]) {
    const broken = structuredClone(active);
    change(broken);
    assert.throws(() => readDeploymentJournal({ version: 1, active: broken }), change.toString());
  }
  assert.deepEqual(h.calls, []);
});

test("a new incident signalled during the idle notification gets a separate recovery run", async () => {
  let attempts = 0;
  let second;
  const runner = createDeploymentRecoveryRunner({
    pending: false,
    recover: async () => { attempts++; },
    onStateChange: state => {
      if (state === "idle" && !second) second = runner.run();
    },
  });
  const first = runner.run();
  await first;
  await second;
  assert.notEqual(first, second);
  assert.equal(attempts, 2);
  assert.equal(runner.state, "idle");
  runner.stop();
});
