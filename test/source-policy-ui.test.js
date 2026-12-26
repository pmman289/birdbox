import test from "node:test";
import assert from "node:assert/strict";
import {
  deleteScopeWarning, matchingScope, planTargets, verifiedPlans, verifiedRuleChanges,
} from "../apps/web/src/resources/source-policy-plans.ts";
import {
  assertTaskCurrent, assertTaskDetail, assertTaskList, confirmedTask, confirmTaskMessage,
} from "../apps/web/src/resources/source-policy-tasks.ts";

const nodes = [
  { id: "a", name: "Agent", transport: "agent" },
  { id: "l", name: "Local", transport: "local" },
  { id: "s", name: "Legacy", transport: "ssh" },
];
const source = {
  kind: "source", table: 50123, priority: 10200, source: "192.0.2.0/24", destination: null,
  groupId: "group", egressAddress: "198.51.100.1",
};
const manual = {
  resourceId: "office", resourceLabel: "Office", nodeId: "l", nodeName: "Local",
  operation: "update", management: "local", managedRules: [source], rules: [source],
  removeManagedRules: [], instructions: [], platform: "linux", applyScript: "DATA_ONLY",
};
const agent = { ...manual, management: "agent", nodeName: "Agent", nodeId: "a" };
const task = {
  id: "task_" + "1".repeat(32), resourceId: "office", resourceLabel: "Office",
  nodeId: "l", nodeName: "Local", management: "local", operation: "update", action: "apply",
  targetLabel: "本机 Local · 192.0.2.1", canConfirm: true, blockedReason: null, taskRevision: 4, updatedAt: "2026-12-20T00:00:00.000Z",
};
const detail = { inventoryRevision: 8, task, plan: manual, previousRules: [source] };
const list = { inventoryRevision: 8, tasks: [task] };

test("source policy targeting uses saved and proposed scopes independently of the dashboard", () => {
  assert.deepEqual([...planTargets(nodes, ["a"], ["l"])], [["a", "agent"], ["l", "local"]]);
  assert.deepEqual([...planTargets(nodes, ["l"])], [["l", "local"]]);
  assert.deepEqual([...planTargets(nodes, null, ["s"])], [["a", "agent"], ["l", "local"], ["s", "manual"]]);
  assert.throws(() => planTargets(nodes, ["missing"]), /找不到节点/);
  assert.equal(matchingScope(["a", "s"], ["s", "a"]), true);
  assert.equal(matchingScope(["a", "s"], ["s", "s"]), false);
  assert.equal(matchingScope(null, ["a", "l", "s"]), false);
  assert.match(deleteScopeWarning(planTargets(nodes, ["l", "s"])), /本机 1 个、旧 SSH 1 个.*手工/);
});

test("source policy receipts reject equal-count substitutions, incomplete and duplicated targets, and Agent operation swaps", () => {
  const targets = planTargets(nodes, ["a", "l"]);
  const check = plans => verifiedPlans(plans, "office", "update", targets);
  assert.equal(check([manual, agent]).get("a"), agent);
  for (const plans of [
    [agent], [agent, agent], [agent, manual, manual],
    [agent, { ...manual, nodeId: "s" }], [agent, { ...manual, management: "manual" }],
    [{ ...agent, operation: "reconcile" }, manual], [agent, { ...manual, operation: "create" }],
    [agent, { ...manual, resourceId: "wrong" }],
  ]) assert.equal(check(plans), null);
});

test("rule preview retains same-count replacements and checks every node, action and rule selector", () => {
  const targets = planTargets(nodes, ["l"]);
  const item = { ...manual, addRules: [{ ...source, source: "203.0.113.0/24" }], removeRules: [source] };
  const check = changes => verifiedRuleChanges(changes, "office", targets);
  assert.equal(check([item]).get("l").addRules[0].source, "203.0.113.0/24");
  for (const changes of [[], [item, item], [{ ...item, nodeId: "a" }], [{ ...item, management: "agent" }],
    [{ ...item, resourceId: "wrong" }], [{ ...item, removeRules: [{ ...source, priority: 0 }] }],
    [{ ...item, addRules: [{ ...source, kind: "gateway" }] }]]) assert.equal(check(changes), null);
});

test("task list must be current, unique and still contain the same version after the command request", () => {
  assert.doesNotThrow(() => assertTaskList(list, 7));
  assert.doesNotThrow(() => assertTaskCurrent(list, task, 8));
  assert.throws(() => assertTaskList(list, 9));
  assert.throws(() => assertTaskList({ ...list, tasks: [task, task] }, 8));
  assert.doesNotThrow(() => assertTaskList({ ...list, tasks: [{ ...task, taskRevision: 9 }] }, 8));
  for (const taskRevision of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => assertTaskList({ ...list, tasks: [{ ...task, taskRevision }] }, 8));
  }
  for (const canConfirm of [false, "true", undefined]) {
    assert.throws(() => assertTaskList({ ...list, tasks: [{ ...task, canConfirm }] }, 8));
  }
  assert.throws(() => assertTaskCurrent({ ...list, tasks: [] }, task, 8));
  assert.throws(() => assertTaskCurrent({ ...list, tasks: [{ ...task, taskRevision: 5 }] }, task, 8));
});

test("no task can expose a command for a different node, mapping, revision, management method, operation or action", () => {
  assert.doesNotThrow(() => assertTaskDetail(detail, task, 8));
  for (const patch of [
    { nodeId: "s" }, { resourceId: "other" }, { resourceLabel: "Renamed" }, { nodeName: "Replaced" },
    { management: "manual" }, { operation: "delete" }, { operation: "reconcile" }, { rules: [] }, { platform: "other" },
  ]) assert.throws(() => assertTaskDetail({ ...detail, plan: { ...manual, ...patch } }, task, 8));
  for (const patch of [{ id: "other" }, { targetLabel: "SSH new.example:22" }, { taskRevision: 3 }, { action: "cleanup" }, { blockedReason: "changed" }]) {
    assert.throws(() => assertTaskDetail({ ...detail, task: { ...task, ...patch } }, task, 8));
  }
  assert.throws(() => assertTaskDetail(detail, task, 9));
});

test("a blocked task only allows history, a cleanup cannot masquerade as an apply", () => {
  const cleanup = { ...task, action: "cleanup", operation: "delete" };
  const blocked = { ...cleanup, blockedReason: "original target removed" };
  const pending = { ...task, canConfirm: false, blockedReason: "pending retirement" };
  assert.doesNotThrow(() => assertTaskDetail({ ...detail, task: pending, plan: null }, pending, 8));
  assert.throws(() => assertTaskList({ ...list, tasks: [{ ...pending, canConfirm: true }] }, 8));
  assert.equal(confirmedTask({ confirmed: true, taskId: pending.id, inventoryRevision: 8 }, pending, 8), false);
  const cleanupPlan = { ...manual, operation: "delete", managedRules: [], rules: [], applyScript: null,
    removeManagedRules: [source], cleanupScript: "REMOVE_DATA" };
  assert.doesNotThrow(() => assertTaskDetail({ ...detail, task: blocked, plan: null }, blocked, 8));
  assert.throws(() => assertTaskDetail({ ...detail, task: blocked, plan: cleanupPlan }, blocked, 8));
  assert.doesNotThrow(() => assertTaskDetail({ ...detail, task: cleanup, plan: cleanupPlan }, cleanup, 8));
  assert.throws(() => assertTaskDetail({ ...detail, task: cleanup, plan: { ...cleanupPlan, applyScript: "DATA" } }, cleanup, 8));
});

test("a manual completion receipt must identify the reviewed task without changing inventory version", () => {
  const receipt = { confirmed: true, taskId: task.id, inventoryRevision: 8 };
  assert.equal(confirmedTask(receipt, task, 8), true);
  for (const patch of [{ confirmed: false }, { taskId: "other" }, { inventoryRevision: 7 }, { inventoryRevision: 9 }]) {
    assert.equal(confirmedTask({ ...receipt, ...patch }, task, 8), false);
  }
});

test("manual acknowledgement names the original target and task when a node name was reused", () => {
  const text = confirmTaskMessage(task);
  for (const value of [task.id, task.nodeName, task.nodeId, task.targetLabel, "2026-12-20 00:00:00.000 UTC"]) {
    assert.ok(text.includes(value), value);
  }
  assert.throws(() => assertTaskList({ ...list, tasks: [{ ...task, targetLabel: "" }] }, 1));
  assert.throws(() => assertTaskList({ ...list, tasks: [{ ...task, updatedAt: "invalid" }] }, 1));
});
