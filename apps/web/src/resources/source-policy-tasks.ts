import type {
  SourcePolicyTask, SourcePolicyTaskDetail, SourcePolicyTaskList, SourcePolicyTaskReceipt,
} from "@birdbox/contracts/api";
import { validRules, verifiedPlans } from "./source-policy-plans";

const identifier = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const revision = (value: number) => Number.isSafeInteger(value) && value >= 1;

export function validTasks(tasks: readonly SourcePolicyTask[]) {
  if (!Array.isArray(tasks)) return false;
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task || ![task.id, task.resourceId, task.resourceLabel, task.nodeId, task.nodeName, task.targetLabel, task.updatedAt].every(identifier)
      || !Number.isFinite(Date.parse(task.updatedAt))
      || !revision(task.taskRevision) || ids.has(task.id) || !["local", "manual"].includes(task.management)
      || !["create", "update", "delete"].includes(task.operation) || !["cleanup", "apply"].includes(task.action)
      || (task.operation === "delete" && task.action !== "cleanup")
      || typeof task.canConfirm !== "boolean"
      || (task.blockedReason !== null && !identifier(task.blockedReason))
      || (task.blockedReason === null && !task.canConfirm)
      || (task.blockedReason !== null && task.action === "apply" && task.canConfirm)) return false;
    ids.add(task.id);
  }
  return true;
}

export function assertTaskList(value: SourcePolicyTaskList, minimumRevision: number) {
  // Resolving a retired endpoint can advance a pending task without changing the inventory.
  if (!value || !revision(value.inventoryRevision) || value.inventoryRevision < minimumRevision || !validTasks(value.tasks)) {
    throw new Error("手工任务列表不完整或版本过旧，请刷新任务。");
  }
}

/** A confirmation removes a task without advancing inventoryRevision.
 * Check the selected task itself on every read, even at the same revision. */
export function sameTask(a: SourcePolicyTask, b?: SourcePolicyTask) {
  return b !== undefined && a.id === b.id && a.taskRevision === b.taskRevision
    && a.resourceId === b.resourceId && a.nodeId === b.nodeId && a.resourceLabel === b.resourceLabel
    && a.nodeName === b.nodeName && a.targetLabel === b.targetLabel && a.operation === b.operation && a.management === b.management
    && a.action === b.action && a.canConfirm === b.canConfirm && a.blockedReason === b.blockedReason && a.updatedAt === b.updatedAt;
}

export function assertTaskCurrent(list: SourcePolicyTaskList, task: SourcePolicyTask, inventoryRevision: number) {
  if (list.inventoryRevision !== inventoryRevision || !sameTask(task, list.tasks.find(item => item.id === task.id))) {
    throw new Error("任务已变化或已被确认，请刷新列表并重新核对。");
  }
}

export function assertTaskDetail(detail: SourcePolicyTaskDetail, task: SourcePolicyTask, inventoryRevision: number) {
  if (!detail || detail.inventoryRevision !== inventoryRevision || !validTasks([detail.task])
    || !sameTask(task, detail.task) || !validRules(detail.previousRules)) {
    throw new Error("任务与最新库存、节点或操作不一致，请刷新列表并重新核对。");
  }
  const plan = detail.plan;
  if (task.blockedReason) {
    if (plan !== null) throw new Error("目标已变化，不能使用返回的计划。请刷新任务。");
    return;
  }
  if (!plan || !verifiedPlans([plan], task.resourceId, task.operation, new Map([[task.nodeId, task.management]]))
    || plan.nodeName !== task.nodeName || plan.resourceLabel !== task.resourceLabel
    || !["linux", "openwrt"].includes(plan.platform) || !Array.isArray(plan.instructions)
    || !validRules(plan.rules) || !validRules(plan.managedRules) || !validRules(plan.removeManagedRules)
    || (plan.rules.length > 0) !== (task.action === "apply")
    || (task.action === "cleanup" && (plan.applyScript || plan.systemdUnit))
    || (task.action === "apply" && plan.platform === "linux" && !plan.applyScript)) {
    throw new Error("计划与手工任务不匹配，已隐藏执行内容。请刷新任务。");
  }
}

export function confirmedTask(value: SourcePolicyTaskReceipt, task: SourcePolicyTask, inventoryRevision: number) {
  return task.canConfirm && value?.confirmed === true && value.taskId === task.id && value.inventoryRevision === inventoryRevision;
}

export function updatedTime(task: SourcePolicyTask) {
  return new Date(task.updatedAt).toISOString().replace("T", " ").replace("Z", " UTC");
}

export function confirmTaskMessage(task: SourcePolicyTask) {
  const action = task.action === "apply" ? "应用规则" : "清理规则";
  return [
    `确认已在“${task.nodeName}”（${task.nodeId}）手工完成“${task.resourceLabel}”的${action}？`,
    `原目标 ${task.targetLabel}`,
    `任务编号 ${task.id} · 版本 ${task.taskRevision}`,
    `更新于 ${updatedTime(task)}`,
    "确认只移除这条待办，不会在节点上执行任何操作。",
  ].join("\n");
}
