import assert from "node:assert/strict";
import test from "node:test";
import { validateInventory } from "../src/bird-inventory.js";
import { MemoryDatabase } from "../src/database.js";
import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import { setupResourceApi } from "./helpers/resource-api.js";

const policies = "/api/source-policies";
const tasks = "/api/source-policy-tasks";
const key = "inventory_source_policy_tasks";
const local = { id: "here", name: "Local", transport: "local", routerId: "192.0.2.1" };
const ssh = { id: "old", name: "Legacy", transport: "ssh", sshHost: "old.example", routerId: "192.0.2.2" };
const agent = { id: "auto", name: "Agent", transport: "agent", routerId: "192.0.2.3",
  deploymentMode: "include", generatedConfigPath: "/var/lib/birdbox/generated.conf" };
const mapping = (id = "edge", nodeIds = ["here"], source = "198.51.100.0/24", gateway = "192.0.2.10") => ({
  id, label: "Mapping " + id, nodeIds, copyInternalRoutes: false, enabled: true, rulePriorityBase: 10000,
  groups: [{ id: "gateway", sources: [source], egressAddress: gateway, kernelTable: 500 }],
});
const proof = detail => ({ taskRevision: detail.task.taskRevision, inventoryRevision: detail.inventoryRevision });
const selections = rules => rules.map(rule => rule.source ?? rule.destination).sort();

// Only exercise the inventory transaction for local and SSH targets. Remote
// deployment, where needed, uses the in-memory Agent adapter in setupResourceApi.
async function fixture(t, { nodes = [local], sourcePolicies = [], database = new MemoryDatabase() } = {}) {
  const h = await setupResourceApi(t, { database, inventory: validateInventory({ nodes, sourcePolicies }) });
  const { deploymentService: service } = h;
  const apply = service.applyPrepared.bind(service);
  t.mock.method(service, "applyPrepared", (before, after, ids, hooks) =>
    apply(before, after, ids.filter(id => before.nodes.some(n => n.id === id && n.transport === "agent")
      && after.nodes.some(n => n.id === id && n.transport === "agent")), hooks));
  t.mock.method(service, "preflight", async () => ({ ok: true, stdout: "", stderr: "" }));
  async function api(method, path, payload, expected = 200) {
    const response = await h.request(method, path, payload);
    assert.equal(response.statusCode, expected, response.body.slice(0, 400));
    return response.json();
  }
  return { ...h, api, list: () => api("GET", tasks), detail: id => api("GET", tasks + "/" + id),
    confirm: (detail, expected = 200) => api("POST", tasks + "/" + detail.task.id + "/confirm", proof(detail), expected) };
}

test("preview never returns a script, task or command even on a rejected preflight", async t => {
  const h = await fixture(t);
  const draft = mapping();
  delete draft.id;
  for (const mode of ["plan", "pass", "fail"]) {
    h.deploymentService.preflight.mock.mockImplementation(async () => ({ ok: mode !== "fail", stderr: "", stdout: "" }));
    const result = await h.api("POST", policies + "/preview", { ...draft, ...(mode === "plan" && { mode }) });
    assert.equal(result.valid, mode === "plan" ? undefined : mode === "pass");
    assert.equal(result.manualTasks, undefined);
    assert.equal(result.manualPlans.length, 1);
    const [plan] = result.manualPlans;
    for (const field of ["applyScript", "cleanupScript", "systemdInstallScript", "systemdUnit"]) assert.equal(plan[field], null);
    assert.deepEqual(plan.instructions, []);
    assert.doesNotMatch(JSON.stringify(result), /#!\/bin\/sh|systemctl|ip -4 rule /);
    assert.deepEqual(selections(result.ruleChanges[0].addRules), ["192.0.2.10/32", "198.51.100.0/24"]);
    assert.deepEqual(result.ruleChanges[0].removeRules, []);
  }
  assert.equal(await h.database.readState(key), null);
  assert.deepEqual((await h.list()).tasks, []);
  assert.deepEqual(h.calls, []);
});

test("a committed creation remains actionable after restart; protected task reads and a versioned one-shot confirmation", async t => {
  const h = await fixture(t);
  const saved = await h.api("POST", policies, mapping(), 201);
  assert.equal(saved.manualTasks.length, 1);
  const [task] = saved.manualTasks;
  assert.equal(task.action, "apply");
  assert.equal(task.management, "local");
  assert.equal(task.operation, "create");
  const restarted = await fixture(t, { database: h.database });
  for (const [method, url] of [["GET", tasks], ["GET", tasks + "/" + task.id], ["POST", tasks + "/" + task.id + "/confirm"]]) {
    assert.equal((await restarted.app.inject({ method, url })).statusCode, 401);
  }
  const list = await restarted.list();
  assert.deepEqual(list, { inventoryRevision: saved.inventoryRevision, tasks: [task] });
  assert.match(task.targetLabel, /Local .*192\.0\.2\.1 .*\/etc\/bird/);
  assert.doesNotMatch(JSON.stringify(list), /applyScript|previousRules|"target"|#!\/bin\/sh/);
  const detail = await restarted.detail(task.id);
  assert.deepEqual(detail.previousRules, []);
  assert.deepEqual(detail.plan, saved.manualPlans[0]);
  assert.match(detail.plan.applyScript, /198\.51\.100\.0\/24/);
  for (const bad of [{}, { ...proof(detail), inventoryRevision: null }, { ...proof(detail), taskRevision: "1" }]) {
    await restarted.api("POST", tasks + "/" + task.id + "/confirm", bad, 400);
  }
  for (const field of ["inventoryRevision", "taskRevision"]) {
    const error = await restarted.api("POST", tasks + "/" + task.id + "/confirm", { ...proof(detail), [field]: 111 }, 409);
    assert.equal(error.code, "STATE_CONFLICT");
  }
  assert.deepEqual(await restarted.list(), list);
  assert.deepEqual(await restarted.confirm(detail), { confirmed: true, taskId: task.id, inventoryRevision: list.inventoryRevision });
  assert.deepEqual(await restarted.list(), { ...list, tasks: [] });
  await restarted.confirm(detail, 409);
  await restarted.api("GET", tasks + "/" + task.id, undefined, 404);
});

test("a task acknowledged during preview or after review invalidates only the reviewed manual action, even at the same inventory revision", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const path = policies + "/edge";
  const edit = source => mapping("edge", ["here"], source);
  const first = await h.api("PUT", path, edit("203.0.113.0/24"));
  const before = await h.detail(first.manualTasks[0].id);
  const reviewed = await h.api("POST", policies + "/preview", edit("198.18.0.0/16"));
  assert.deepEqual(selections(reviewed.ruleChanges[0].removeRules), ["198.51.100.0/24", "203.0.113.0/24"]);
  await h.confirm(before);
  const rejection = await h.api("PUT", path, {
    ...reviewed.resource, mode: "apply", inventoryRevision: reviewed.inventoryRevision,
    candidateHash: reviewed.candidateHash, previewId: reviewed.previewId,
  }, 409);
  assert.equal(rejection.code, "SOURCE_POLICY_PREVIEW_STALE");
  assert.deepEqual((await h.list()).tasks, []);
  const next = await h.api("PUT", path, edit("198.18.0.0/16"));
  const pending = await h.detail(next.manualTasks[0].id);
  assert.deepEqual(selections(pending.plan.removeManagedRules), ["203.0.113.0/24"]);
  h.deploymentService.preflight.mock.mockImplementationOnce(async () => {
    await h.confirm(pending);
    return { ok: true, stdout: "", stderr: "" };
  });
  const failed = await h.api("POST", policies + "/preview", { ...edit("198.19.0.0/16"), label: "Changes BIRD" }, 409);
  assert.equal(failed.code, "SOURCE_POLICY_PREVIEW_STALE");
  assert.deepEqual((await h.list()).tasks, []);
});

test("old local and SSH mappings accumulate all generations through scope exit, reentry, disabling, deletion and restart", async t => {
  const original = mapping("edge", ["here", "old"]);
  const h = await fixture(t, { nodes: [local, ssh], sourcePolicies: [original] });
  const path = policies + "/edge";
  assert.deepEqual((await h.list()).tasks, [], "upgrading an existing inventory creates no fictitious history");
  const change = (ids, source, gateway) => {
    const resource = mapping("edge", ids, source, gateway);
    resource.groups[0].kernelTable = gateway === "192.0.2.11" ? 501 : 502;
    return resource;
  };
  const oldOnly = change(["old"], "203.0.113.0/24", "192.0.2.11");
  const proposed = await h.api("POST", policies + "/preview", oldOnly);
  assert.deepEqual(proposed.ruleChanges.map(row => [row.nodeId, row.management, row.addRules.length, row.removeRules.length]),
    [["here", "local", 0, 2], ["old", "manual", 2, 2]]);
  const reduced = await h.api("PUT", path, oldOnly);
  assert.deepEqual(reduced.manualTasks.map(item => item.action), ["cleanup", "apply"]);
  const [first, second] = reduced.manualTasks;
  const firstRemoval = await h.detail(first.id);
  assert.equal(firstRemoval.plan.applyScript, null);
  assert.match(firstRemoval.plan.cleanupScript, /198\.51\.100\.0\/24/);
  const reentry = change(["here", "old"], "198.18.0.0/16", "192.0.2.12");
  const saved = await h.api("PUT", path, reentry);
  assert.deepEqual(saved.manualTasks.map(item => item.id), [first.id, second.id]);
  const oldSources = ["192.0.2.10/32", "198.51.100.0/24"];
  assert.deepEqual(selections(saved.manualPlans[0].removeManagedRules), oldSources);
  const both = [...oldSources, "192.0.2.11/32", "203.0.113.0/24"].sort();
  assert.deepEqual(selections(saved.manualPlans[1].removeManagedRules), both);
  const restored = await h.api("GET", path + "/plan?nodeId=old");
  assert.equal(restored.inventoryRevision, saved.inventoryRevision);
  assert.deepEqual(selections(restored.plan.removeManagedRules), both);
  await h.confirm(firstRemoval, 409);
  const disabled = await h.api("PUT", path, { enabled: false });
  assert.ok(disabled.manualTasks.every(item => item.action === "cleanup"));
  assert.equal((await h.detail(second.id)).plan.applyScript, null);
  const deleted = await h.api("DELETE", path);
  assert.equal(deleted.inventory.sourcePolicies.length, 0);
  assert.equal(deleted.manualTasks.length, 2);
  const raw = await h.database.readState(key);
  assert.doesNotMatch(JSON.stringify(raw), /sshHost|sshUser|script|systemctl|password|token|ConfigPath|#!\/bin\/sh/i);
  assert.equal(second.targetLabel, "SSH old.example:22 · 192.0.2.2");
  const recovery = await fixture(t, { database: h.database });
  const list = await recovery.list();
  assert.equal(list.tasks.length, 2);
  assert.ok(list.tasks.every(item => item.operation === "delete" && item.action === "cleanup"));
  const left = await recovery.detail(first.id);
  const right = await recovery.detail(second.id);
  assert.deepEqual(selections(left.plan.removeManagedRules), [...oldSources, "192.0.2.12/32", "198.18.0.0/16"].sort());
  assert.deepEqual(selections(right.plan.removeManagedRules), [...both, "192.0.2.12/32", "198.18.0.0/16"].sort());
  assert.equal(right.plan.operation, "delete");
  assert.match(right.plan.systemdInstallScript, /systemctl disable .*source-policy-edge/);
  assert.equal(right.plan.upgradeRequired, true);
  await recovery.confirm(left);
  assert.deepEqual(await recovery.detail(second.id), right);
  await recovery.confirm(right);
  assert.deepEqual((await recovery.list()).tasks, []);
});

test("a reused selector and a shared gateway remain protected even when an old task is fetched after deletion", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const deleted = await h.api("DELETE", policies + "/edge");
  const id = deleted.manualTasks[0].id;
  const before = await h.detail(id);
  assert.equal(before.plan.removeManagedRules.length, 2);
  const reused = await h.api("POST", policies, mapping(), 201);
  assert.notEqual(reused.resource.id, "edge");
  const after = await h.detail(id);
  assert.equal(after.task.action, "cleanup");
  assert.equal(after.plan.cleanupScript, null);
  assert.deepEqual(after.plan.removeManagedRules, []);
  // The optional migration embeds the current sibling's own helper. Its
  // body is data for write_file and is not run by this uninstall operation.
  const uninstall = after.plan.systemdInstallScript.replace(/<<'BIRDBOX_SOURCE_POLICY_HELPER'[\s\S]*?\nBIRDBOX_SOURCE_POLICY_HELPER/g, "");
  assert.doesNotMatch(uninstall, /rule del|systemctl stop .*source-gateway/,
    "a stale cleanup may not replay the old source deletion");
  assert.doesNotMatch(after.plan.systemdInstallScript, /rule del .*to '192\.0\.2\.10\/32'/);
  assert.match(after.plan.systemdInstallScript, /if .*source-gateway-192_0_2_10\.service.*then\nwrite_file .*source-gateway/);
  assert.match(after.plan.systemdInstallScript, /exit 0.*source-policy-edge\.sh/);
  await h.confirm(before, 409);
  const changed = await h.api("PUT", policies + "/" + reused.resource.id,
    { groups: [{ ...reused.resource.groups[0], sources: ["203.0.113.0/24"] }] }, 409);
  assert.equal(changed.code, "SOURCE_POLICY_RULE_RESERVED");
  await h.confirm(after);
  const released = await h.api("PUT", policies + "/" + reused.resource.id,
    { groups: [{ ...reused.resource.groups[0], sources: ["203.0.113.0/24"] }] });
  assert.equal(released.manualPlans[0].removeGatewayRules.length, 0);
});

test("a later shared gateway claim suppresses old cleanup until its last owner also exits", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const deleted = await h.api("DELETE", policies + "/edge");
  const id = deleted.manualTasks[0].id;
  const other = mapping("other", ["here"], "203.0.113.0/24");
  other.groups[0].kernelTable = 501;
  other.rulePriorityBase = 11024;
  const reused = await h.api("POST", policies, other, 201);
  const now = await h.detail(id);
  assert.deepEqual(selections(now.plan.removeManagedRules), ["198.51.100.0/24"]);
  assert.doesNotMatch(now.plan.cleanupScript, /192\.0\.2\.10|203\.0\.113/);
  await h.api("DELETE", policies + "/" + reused.resource.id);
  const last = await h.detail(id);
  assert.deepEqual(selections(last.plan.removeManagedRules), ["192.0.2.10/32", "198.51.100.0/24"]);
});

test("a retired SSH endpoint cannot receive old instructions after restoration, promotion or reuse of the same ID", async t => {
  const h = await fixture(t, { nodes: [ssh], sourcePolicies: [mapping("edge", ["old"])] });
  const saved = await h.api("PUT", policies + "/edge", mapping("edge", ["old"], "203.0.113.0/24"));
  const task = saved.manualTasks[0];
  const before = await h.detail(task.id);
  assert.ok(before.plan);
  const patch = fields => h.deploymentService.mutateAndApply(state => Object.assign(state.nodes[0], fields), []);
  await patch({ name: "Renamed" });
  const renamed = await h.detail(task.id);
  assert.equal(renamed.task.nodeName, "Renamed");
  assert.equal(renamed.plan.nodeName, "Renamed");
  await patch({ sshHost: "replacement.example" });
  const after = await h.detail(task.id);
  assert.equal(after.plan, null);
  assert.equal(after.task.targetLabel, "SSH old.example:22 · 192.0.2.2");
  assert.ok(after.task.blockedReason);
  assert.deepEqual(selections(after.previousRules), ["192.0.2.10/32", "198.51.100.0/24", "203.0.113.0/24"]);
  await patch({ sshHost: ssh.sshHost });
  assert.equal((await h.detail(task.id)).plan, null);
  const restored = await h.list();
  assert.ok(restored.tasks.every(item => item.blockedReason));
  const active = restored.tasks.find(item => item.id !== task.id && item.targetLabel === task.targetLabel);
  assert.notEqual(active.id, task.id);
  const blocked = await h.detail(active.id);
  assert.equal(blocked.plan, null);
  assert.equal(blocked.task.action, "apply");
  assert.equal(blocked.task.canConfirm, false);
  assert.equal((await h.confirm(blocked, 409)).code, "SOURCE_POLICY_TARGET_BLOCKED");
  await assert.rejects(patch({ ...agent, id: "old" }), { code: "SOURCE_POLICY_TASK_PENDING" });
  await h.confirm(before, 409);
  await h.confirm(await h.detail(task.id));
  assert.equal((await h.list()).tasks.length, 2);
  await h.confirm(blocked, 409);
  const current = await h.detail(active.id);
  assert.deepEqual(current.plan.removeManagedRules, []);
  await h.confirm(current);
  await patch({ ...agent, id: "old" });
  assert.ok((await h.list()).tasks.every(item => item.blockedReason));
});

test("node removal marks a deleted mapping's task permanently blocked and commits alongside another companion", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const deletion = await h.api("DELETE", policies + "/edge");
  const id = deletion.manualTasks[0].id;
  await assert.rejects(h.deploymentService.mutateAndApply(state => { state.nodes = []; }, [], {
    prepareState: () => h.store.prepareOspfDraftUpdates({ ...local }, draft => draft),
  }), { code: "STATE_CONFLICT" });
  assert.ok((await h.detail(id)).plan);
  const current = await h.store.read();
  await h.deploymentService.mutateAndApply(state => { state.nodes = []; }, [], {
    prepareState: () => h.store.prepareOspfDraftUpdates(current, draft => draft),
  });
  assert.equal((await h.database.readState("inventory_ospf_drafts")).revision, 1);
  const orphan = await h.detail(id);
  assert.equal(orphan.plan, null);
  assert.match(orphan.task.blockedReason, /已移除/);
  await h.deploymentService.mutateAndApply(state => { state.nodes = [local]; }, []);
  assert.equal((await h.detail(id)).plan, null);
  await h.confirm(orphan, 409);
  await h.confirm(await h.detail(id));
  assert.deepEqual((await h.list()).tasks, []);
});

test("CIDR-only preview differentiates automatic net changes, unchanged gateway nodes and historical manual removals", async t => {
  const edit = source => mapping("edge", null, source);
  const gateway = { ...agent, id: "gateway", routerId: "192.0.2.4", igpAddress: "192.0.2.10" };
  const h = await fixture(t, { nodes: [local, agent, gateway], sourcePolicies: [edit("198.51.100.0/24")] });
  const saved = await h.api("PUT", policies + "/edge", edit("203.0.113.0/24"));
  assert.deepEqual(saved.manualTasks.map(task => task.nodeId), ["here"]);
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method]), [["auto", "network.ip_rules"]]);
  const review = await h.api("POST", policies + "/preview", edit("198.18.0.0/16"));
  assert.ok(review.valid && review.configs.every(item => !item.checked && !item.diff));
  assert.deepEqual(review.ruleChanges.map(change => [
    change.nodeId, change.management, selections(change.addRules), selections(change.removeRules),
  ]), [
    ["here", "local", ["198.18.0.0/16"], ["198.51.100.0/24", "203.0.113.0/24"]],
    ["auto", "agent", ["198.18.0.0/16"], ["203.0.113.0/24"]],
    ["gateway", "agent", [], []],
  ]);
  assert.equal(h.calls.length, 1);
  const unchanged = await h.api("POST", policies + "/preview", saved.resource);
  assert.deepEqual(unchanged.ruleChanges[1].addRules, []);
  assert.deepEqual(unchanged.ruleChanges[1].removeRules, []);
  assert.deepEqual(selections(unchanged.ruleChanges[0].removeRules), ["198.51.100.0/24"]);
});

test("Agent rollback cannot publish new manual history; a committed deletion survives a failed journal cleanup", async t => {
  const original = mapping("edge", null);
  const h = await fixture(t, { nodes: [local, agent], sourcePolicies: [original] });
  const url = policies + "/edge";
  const saved = await h.api("PUT", url, mapping("edge", null, "203.0.113.0/24"));
  const id = saved.manualTasks[0].id;
  const before = await h.detail(id);
  const state = await h.database.readState(key);
  let calls = 0;
  h.failures.set("auto:network.ip_rules", () => calls++ === 0 ? "rejected" : null);
  const failed = await h.api("PUT", url, mapping("edge", null, "198.18.0.0/16"), 502);
  assert.equal(failed.deployment.rollback.succeeded, true);
  assert.deepEqual(await h.database.readState(key), state);
  assert.deepEqual(await h.detail(id), before);
  h.failures.clear();
  t.mock.method(h.deploymentService, "clearJournal", async () => { throw new Error("simulated lost cleanup"); }, { times: 1 });
  const deleted = await h.api("DELETE", url, undefined, 503);
  assert.equal(deleted.code, "DEPLOYMENT_CLEANUP_PENDING");
  const detail = await h.detail(id);
  assert.equal(detail.task.operation, "delete");
  assert.deepEqual(selections(detail.plan.removeManagedRules), ["192.0.2.10/32", "198.51.100.0/24", "203.0.113.0/24"]);
  assert.deepEqual((await h.store.read()).sourcePolicies, []);
  assert.equal((await h.deploymentService.readJournal()).active.direction, "forward");
  await h.confirm(detail, 503);
  await h.deploymentService.recover();
  assert.deepEqual(await h.detail(id), detail);
  await h.confirm(detail);
  assert.deepEqual((await h.list()).tasks, []);
});

test("confirmation and update serialize; a competing inventory writer cannot consume the old cleanup", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const path = policies + "/edge";
  const saved = await h.api("PUT", path, { enabled: false });
  const id = saved.manualTasks[0].id;
  const old = await h.detail(id);
  const replace = h.database.replaceState.bind(h.database);
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(h.database, "replaceState", async (...args) => {
    assert.equal(args[0], "inventory");
    pending.resolve();
    await release.promise;
    return replace(...args);
  }, { times: 1 });
  const update = h.api("PUT", path, mapping("edge", ["here"], "203.0.113.0/24"));
  await pending.promise;
  try {
    await h.confirm(old, 409);
    assert.deepEqual(await h.detail(id), old);
  } finally {
    release.resolve();
  }
  await update;
  const current = await h.detail(id);
  assert.deepEqual(selections(current.plan.removeManagedRules), ["198.51.100.0/24"]);
  await h.confirm(old, 409);
  t.mock.method(h.database, "replaceState", async (...args) => {
    assert.equal(args[0], key);
    await h.store.mutate(state => { state.nodes[0].name = "Moved"; });
    return replace(...args);
  }, { times: 1 });
  assert.equal((await h.confirm(current, 409)).code, "STATE_CONFLICT");
  const latest = await h.detail(id);
  assert.equal(latest.task.taskRevision, current.task.taskRevision);
  assert.ok(latest.inventoryRevision > current.inventoryRevision);
  assert.equal(latest.plan.nodeName, "Moved");
  await h.confirm(latest);
  assert.deepEqual((await h.list()).tasks, []);
});

test("a lost commit acknowledgement is verified against both rows; a racing GET cannot return a consumed plan", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const replace = h.database.replaceState.bind(h.database);
  t.mock.method(h.database, "replaceState", async (...args) => {
    await replace(...args);
    throw new Error("simulated lost acknowledgement");
  });
  const saved = await h.api("DELETE", policies + "/edge");
  const task = saved.manualTasks[0];
  const old = await h.detail(task.id);
  const read = h.database.readState.bind(h.database);
  let consumed = false;
  t.mock.method(h.database, "readState", async (...args) => {
    const row = await read(...args);
    if (!consumed && args[0] === key) {
      consumed = true;
      await h.confirm(old);
    }
    return row;
  });
  await h.api("GET", tasks + "/" + task.id, undefined, 404);
  assert.deepEqual(await h.list(), { inventoryRevision: saved.inventoryRevision, tasks: [] });
});

test("a truly uncertain commit can be reconciled from the durable manual task without repeating the write", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const replace = h.database.replaceState.bind(h.database);
  const read = h.database.readState.bind(h.database);
  t.mock.method(h.database, "replaceState", async (...args) => {
    await replace(...args);
    throw new Error("acknowledgement lost");
  }, { times: 1 });
  t.mock.method(h.database, "readState", (...args) => {
    if (args[1]?.waitForWriter && args[0] === key) throw new Error("temporary outage");
    return read(...args);
  });
  const result = await h.api("DELETE", policies + "/edge", undefined, 503);
  assert.equal(result.code, "COMMIT_OUTCOME_UNKNOWN");
  const [task] = (await h.list()).tasks;
  assert.equal(task.operation, "delete");
  assert.deepEqual((await h.store.read()).sourcePolicies, []);
  const detail = await h.detail(task.id);
  assert.deepEqual(selections(detail.plan.removeManagedRules), ["192.0.2.10/32", "198.51.100.0/24"]);
  await h.confirm(detail);
});

test("a corrupt or future task ledger never generates a command and is never silently overwritten", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const saved = await h.api("PUT", policies + "/edge", mapping("edge", ["here"], "203.0.113.0/24"));
  const id = saved.manualTasks[0].id;
  const valid = (await h.database.readState(key)).value;
  for (const corrupt of [
    value => { value.version = 2; },
    value => { value.tasks[0].previousRules.find(rule => rule.kind === "source").source += "' private-unsafe"; },
    value => { value.tasks[0].previousRules.find(rule => rule.kind === "gateway").priority = 100; },
    value => { value.tasks[0].script = "private-unsafe"; },
    value => { value.tasks.push(value.tasks[0]); },
  ]) {
    const input = structuredClone(valid);
    corrupt(input);
    await h.database.mutateState(key, null, () => ({ value: input }));
    const before = await h.database.readState(key);
    for (const [method, url] of [["GET", tasks], ["GET", tasks + "/" + id], ["DELETE", policies + "/edge"]]) {
      const error = await h.api(method, url, undefined, 503);
      assert.equal(error.code, "SOURCE_POLICY_TASKS_INVALID");
      assert.doesNotMatch(JSON.stringify(error), /private-unsafe/);
    }
    assert.deepEqual(await h.database.readState(key), before);
    assert.equal((await h.store.read()).sourcePolicies.length, 1);
  }
});

test("storage limits reject preview and commit without truncation and leave room for administrators to confirm old work", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  await h.api("DELETE", policies + "/edge");
  const source = (await h.database.readState(key)).value.tasks[0];
  const ledger = {
    version: 1,
    tasks: Array.from({ length: 2048 }, (_, index) => ({
      ...source, retired: true, id: "task_" + index.toString(16).padStart(32, "0"), resourceId: "retired_" + index,
    })),
  };
  await h.database.mutateState(key, null, () => ({ value: ledger }));
  const draft = mapping();
  delete draft.id;
  for (const url of [policies + "/preview", policies]) {
    assert.equal((await h.api("POST", url, draft, 409)).code, "SOURCE_POLICY_TASK_LIMIT");
    assert.equal((await h.database.readState(key)).value.tasks.length, 2048);
    assert.deepEqual((await h.store.read()).sourcePolicies, []);
  }
  await h.confirm(await h.detail(ledger.tasks[0].id));
  assert.equal((await h.api("POST", policies, draft, 201)).manualTasks.length, 1);
  assert.equal((await h.database.readState(key)).value.tasks.length, 2048);
  const { assertTaskCapacity } = await import("../src/source-policy-history.js");
  assert.throws(() => assertTaskCapacity([{ ...source, resourceLabel: "汉".repeat(1_400_000) }]),
    { code: "SOURCE_POLICY_TASK_LIMIT" });
});

test("pending manual tables and priorities are reserved for automatic allocation and explicit source or IPv4 Kernel claims", async t => {
  const removed = mapping();
  removed.groups[0].kernelTable = 200;
  const h = await fixture(t, { nodes: [local, agent], sourcePolicies: [removed] });
  const deletion = await h.api("DELETE", policies + "/edge");
  const id = deletion.manualTasks[0].id;
  const pending = await h.detail(id);
  const group = { egressAddress: "192.0.2.20", sources: ["203.0.113.0/24"] };
  const automatic = { nodeIds: ["here"], label: "Other", groups: [group] };
  const kernel = { nodeIds: ["here"], label: "New kernel", name: "new_kernel", ipv4: true, ipv6: false, table: 200 };
  const sketch = await h.api("POST", policies + "/preview", { ...automatic, mode: "plan" });
  assert.equal(sketch.resource.groups[0].kernelTable, 201);
  assert.ok(sketch.resource.rulePriorityBase > 10000);
  const agentOnly = await h.api("POST", policies + "/preview", { ...automatic, nodeIds: ["auto"], rulePriorityBase: 10000 });
  assert.equal(agentOnly.resource.groups[0].kernelTable, 200);
  const kernelPath = "/api/kernels";
  for (const [resource, input, expected] of [
    [policies, { ...automatic, groups: [{ ...group, kernelTable: 200 }] }, "内核路由表 200"],
    [policies, { ...automatic, rulePriorityBase: 10000 }, "规则优先级 10000"],
    [kernelPath, kernel, "内核路由表 200"],
  ]) {
    for (const url of [resource + "/preview", resource]) {
      const error = await h.api("POST", url, input, 409);
      assert.equal(error.code, "SOURCE_POLICY_RULE_RESERVED");
      assert.ok(error.error.includes(expected));
      assert.match(error.error, /确认手动任务/);
    }
  }
  assert.deepEqual(await h.detail(id), pending);
  assert.deepEqual(h.calls, []);
  // A different address family or target uses an independent Linux table.
  const v6 = await h.api("POST", kernelPath + "/preview", { ...kernel, ipv4: false, ipv6: true });
  assert.equal(v6.valid, true);
  const agentKernel = await h.api("POST", kernelPath + "/preview", { ...kernel, nodeIds: ["auto"] });
  assert.equal(agentKernel.valid, true);
  await h.confirm(pending);
  assert.equal((await h.api("POST", kernelPath + "/preview", kernel)).valid, true);
  const installed = await h.api("POST", kernelPath, kernel, 201);
  assert.equal(installed.resource.table, 200);
});

test("same-resource CIDR changes can keep their gateway, but redirecting unmatched old sources requires another table", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const url = policies + "/edge";
  const edited = await h.api("PUT", url, mapping("edge", ["here"], "203.0.113.0/24"));
  const taskId = edited.manualTasks[0].id;
  const overlapping = { nodeIds: ["here"], label: "Other",
    groups: [{ egressAddress: "192.0.2.20", sources: ["198.51.100.128/25"] }] };
  assert.match((await h.api("POST", policies + "/preview", overlapping, 409)).error, /旧规则.*198\.51\.100\.0\/24/);
  assert.equal((await h.api("POST", policies, overlapping, 409)).code, "SOURCE_POLICY_RULE_RESERVED");
  const different = mapping("edge", ["here"], "198.18.0.0/16", "192.0.2.21");
  for (const [method, path] of [["POST", policies + "/preview"], ["PUT", url]]) {
    const error = await h.api(method, path, different, 409);
    assert.equal(error.code, "SOURCE_POLICY_RULE_RESERVED");
    assert.match(error.error, /空闲编号.*先停用原映射/);
  }
  // Retaining just the most recent selector cannot take over older traffic.
  await h.api("PUT", url, mapping("edge", ["here"], "203.0.113.0/24", "192.0.2.21"), 409);
  delete different.groups[0].kernelTable;
  const preview = await h.api("POST", policies + "/preview", different);
  assert.notEqual(preview.resource.groups[0].kernelTable, 500);
  const saved = await h.api("PUT", url, { ...preview.resource, mode: "apply", inventoryRevision: preview.inventoryRevision,
    previewId: preview.previewId, candidateHash: preview.candidateHash });
  assert.equal(saved.resource.groups[0].kernelTable, preview.resource.groups[0].kernelTable);
  const detail = await h.detail(taskId);
  assert.deepEqual(selections(detail.plan.removeManagedRules), ["192.0.2.10/32", "198.51.100.0/24", "203.0.113.0/24"]);
  await h.confirm(detail);
  assert.equal((await h.api("PUT", url, { groups: [{ ...saved.resource.groups[0], kernelTable: 500 }] })).resource.groups[0].kernelTable, 500);
});

test("deleting an Agent-only remainder still returns previously detached manual tasks without expanding the deployment receipt", async t => {
  const h = await fixture(t, { nodes: [local, agent], sourcePolicies: [mapping("edge", ["here", "auto"])] });
  const reduced = await h.api("PUT", policies + "/edge", { nodeIds: ["auto"] });
  const [task] = reduced.manualTasks;
  assert.equal(task.nodeId, "here");
  const deleted = await h.api("DELETE", policies + "/edge");
  assert.deepEqual(deleted.manualPlans.map(plan => plan.nodeId), ["auto"]);
  assert.deepEqual(deleted.manualTasks.map(item => [item.id, item.nodeId, item.operation]), [[task.id, "here", "delete"]]);
  const detail = await h.detail(task.id);
  assert.deepEqual(deleted.manualTasks, [detail.task]);
  assert.match(detail.plan.cleanupScript, /198\.51\.100/);
  assert.ok(h.calls.every(call => call.nodeId === "auto"));
});

test("an old disabled or all-local helper still needs retirement without touching its sibling's selectors", async t => {
  const sibling = mapping("active", ["here"], "203.0.113.0/24", "192.0.2.20");
  sibling.rulePriorityBase = 11024;
  sibling.groups[0].kernelTable = 501;
  const disabled = { ...mapping("disabled"), enabled: false };
  const h = await fixture(t, { nodes: [{ ...local, igpAddress: "192.0.2.10" }],
    sourcePolicies: [disabled, mapping("skipped"), sibling] });
  const ids = [];
  for (const name of ["disabled", "skipped"]) {
    const receipt = await h.api("DELETE", policies + "/" + name);
    assert.equal(receipt.manualTasks.length, 1);
    const id = receipt.manualTasks[0].id;
    ids.push(id);
    const { plan, previousRules } = await h.detail(id);
    assert.deepEqual(previousRules, []);
    assert.deepEqual(plan.removeManagedRules, []);
    assert.equal(plan.cleanupScript, null);
    assert.equal(plan.applyScript, null);
    assert.match(plan.systemdInstallScript, new RegExp("systemctl disable --now 'birdbox-source-policy-" + name + "\\.service'"));
  }
  await h.api("DELETE", policies + "/active");
  for (const id of ids) {
    const detail = await h.detail(id);
    assert.match(detail.plan.systemdInstallScript, /exit 0.*source-policy-/);
    assert.doesNotMatch(detail.plan.systemdInstallScript, /active\.service|rule del|203\.0\.113\.0/);
    await h.confirm(detail);
  }
  assert.deepEqual((await h.list()).tasks.map(task => task.resourceId), ["active"]);
});

test("SSH aliases for two BIRD instances on a single host never expose destructive per-instance cleanup or permit partial promotion", async t => {
  const first = { ...ssh, sshHost: "legacy@OLD.EXAMPLE.", mainConfigPath: "/srv/one/bird.conf", socketPath: "/run/first.ctl" };
  const second = { ...ssh, id: "other", name: "Second", routerId: "192.0.2.4",
    mainConfigPath: "/srv/two/bird.conf", generatedConfigPath: "/srv/two/generated.conf", socketPath: "/run/second.ctl" };
  const h = await fixture(t, { nodes: [first, second], sourcePolicies: [mapping("edge", null)] });
  const promote = () => h.deploymentService.mutateAndApply(state => { state.nodes[0] = { ...agent, id: first.id }; }, []);
  await assert.rejects(promote(), { code: "SOURCE_POLICY_TARGET_BLOCKED" });
  assert.deepEqual(h.calls, []);
  assert.deepEqual((await h.list()).tasks, []);
  const path = policies + "/edge";
  assert.equal((await h.api("GET", path + "/plan?nodeId=other", undefined, 409)).code, "SOURCE_POLICY_TARGET_BLOCKED");
  const preview = await h.api("POST", policies + "/preview", { id: "edge", nodeIds: ["other"] });
  assert.ok(preview.ruleChanges.every(item => !item.removeRules.length && !item.addRules.length));
  const reduced = await h.api("PUT", path, { nodeIds: ["other"] });
  assert.doesNotMatch(JSON.stringify(reduced.manualPlans), /systemctl|ip -4 rule /);
  const [task] = reduced.manualTasks;
  assert.equal(task.targetLabel, "SSH old.example:22 · 192.0.2.2");
  assert.equal(task.nodeId, first.id);
  const detail = await h.detail(task.id);
  assert.equal(detail.plan, null);
  assert.match(detail.task.blockedReason, /多个受管 BIRD 实例/);
  await assert.rejects(promote(), { code: "SOURCE_POLICY_TASK_PENDING" });
  await h.deploymentService.mutateAndApply(state => { state.nodes.shift(); }, []);
  const retired = await h.detail(task.id);
  assert.equal(retired.plan, null);
  assert.ok(retired.task.canConfirm);
  await h.api("GET", path + "/plan?nodeId=other", undefined, 409);
  await h.confirm(retired);
  assert.equal((await h.api("GET", path + "/plan?nodeId=other")).plan.nodeId, "other");
});

test("shared-host operators can retire the mapping, reconcile both cleanup tasks and then promote", async t => {
  const extra = { ...ssh, id: "other", name: "Second", routerId: "192.0.2.4",
    mainConfigPath: "/srv/two/bird.conf", generatedConfigPath: "/srv/two/generated.conf", socketPath: "/run/second.ctl" };
  const h = await fixture(t, { nodes: [ssh, extra], sourcePolicies: [mapping("edge", null)] });
  const promote = () => h.deploymentService.mutateAndApply(state => { state.nodes[0] = { ...agent, id: ssh.id }; }, []);
  const active = await h.api("PUT", policies + "/edge", mapping("edge", null, "203.0.113.0/24"));
  assert.equal(active.manualTasks.length, 2);
  for (const item of active.manualTasks) {
    assert.equal(item.action, "apply");
    assert.equal(item.canConfirm, false);
    assert.equal((await h.confirm(await h.detail(item.id), 409)).code, "SOURCE_POLICY_TARGET_BLOCKED");
  }
  await assert.rejects(promote(), { code: "SOURCE_POLICY_TASK_PENDING" });
  const deleted = await h.api("DELETE", policies + "/edge");
  assert.equal(deleted.manualTasks.length, 2);
  for (const task of deleted.manualTasks) {
    const detail = await h.detail(task.id);
    assert.equal(detail.plan, null);
    assert.equal(detail.task.action, "cleanup");
    assert.equal(detail.task.canConfirm, true);
    assert.deepEqual(selections(detail.previousRules), ["192.0.2.10/32", "198.51.100.0/24", "203.0.113.0/24"]);
    await h.confirm(detail);
  }
  assert.deepEqual((await h.list()).tasks, []);
  await promote();
  assert.equal((await h.store.read()).nodes[0].transport, "agent");
});

test("forward recovery of a legacy journal captures pending manual rules exactly once", async t => {
  const h = await fixture(t, { sourcePolicies: [mapping()] });
  const before = await h.store.read();
  const after = { ...before, sourcePolicies: [] };
  const journal = await h.deploymentService.beginJournal(before, after, []);
  assert.equal(journal.beforeRevision, undefined);
  await h.deploymentService.recover();
  assert.equal((await h.store.read()).sourcePolicies.length, 0);
  const recovered = await h.list();
  assert.equal(recovered.tasks.length, 1);
  const task = await h.detail(recovered.tasks[0].id);
  assert.deepEqual(selections(task.plan.removeManagedRules), ["192.0.2.10/32", "198.51.100.0/24"]);
  await h.deploymentService.recover();
  assert.deepEqual(await h.list(), recovered);
});

test("the promotion service dispatches no Agent job until the original SSH task has been acknowledged", async t => {
  const previous = { ...ssh, deploymentMode: "include", sshIdentity: "managed", sshUser: "birdbox",
    generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl" };
  const inventory = validateInventory({ nodes: [previous], sourcePolicies: [mapping("edge", ["old"])] });
  const h = await setupResourceApi(t, { inventory });
  // Change just the source selector. No BIRD file is staged on the manual node.
  const saved = await h.deploymentService.mutateAndApply(state => {
    state.sourcePolicies[0].groups[0].sources = ["203.0.113.0/24"];
  }, []);
  const body = { inventoryRevision: h.store.revisionOf(saved.state) };
  const promotion = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock,
    agentBroker: { currentRegistration: () => ({ isCurrent: () => true }) },
    addEvent: () => {}, getEvents: () => [],
  });
  await assert.rejects(promotion.promoteToAgent("old", body), { code: "SOURCE_POLICY_TASK_PENDING", status: 409 });
  assert.deepEqual(h.calls, []);
  assert.equal((await h.store.read()).nodes[0].transport, "ssh");
  const [task] = (await h.request("GET", tasks)).json().tasks;
  const confirmed = await h.request("POST", tasks + "/" + task.id + "/confirm", { ...body, taskRevision: task.taskRevision });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  h.outputs.set("old:bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
  const result = await promotion.promoteToAgent("old", body);
  assert.equal(result.payload.node.transport, "agent");
  assert.deepEqual(h.calls.map(item => item.method), ["bird.access", "bird.inspect", "bird.stage", "bird.apply", "network.ip_rules"]);
  assert.deepEqual((await h.request("GET", tasks)).json().tasks, []);
});

test("BIRD history reviews pending manual transitions separately from remote targets and rejects an obsolete ledger", async t => {
  const edge = source => mapping("edge", null, source);
  const h = await fixture(t, { nodes: [local, agent], sourcePolicies: [edge("198.51.100.0/24")] });
  const { manualTasks } = await h.api("PUT", policies + "/edge", edge("203.0.113.0/24"));
  const input = { action: "restore", inventoryRevision: 2, sourceRevision: 1 };
  const url = "/api/bird/history/restore";
  const review = async () => {
    const data = await h.api("POST", url + "/preview", input);
    assert.equal(data.valid, true);
    assert.deepEqual(data.affectedNodeIds, ["auto"]);
    assert.deepEqual(data.rulesNodeIds, ["auto"]);
    assert.deepEqual(data.manualRules, [{ nodeId: "here", nodeName: "Local", resourceLabel: "Mapping edge", action: "apply", blockedReason: null }]);
    assert.doesNotMatch(JSON.stringify(data), /task_|ip -4 rule/);
    return { ...input, previewId: data.previewId, candidateHash: data.candidateHash };
  };
  const stale = await review();
  await h.confirm(await h.detail(manualTasks[0].id));
  await h.api("POST", url, stale, 409);
  assert.equal(h.calls.length, 1);
  const result = await h.api("POST", url, await review());
  assert.deepEqual(result.deployment.nodeIds, ["auto"]);
  assert.equal(result.manualRules.length, 1);
  assert.equal(result.manualRules[0].nodeId, "here");
  assert.equal((await h.list()).tasks.length, 1);
  assert.equal(h.calls.length, 2);
});
