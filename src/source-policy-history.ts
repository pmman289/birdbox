import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SourcePolicyRuleInstruction as Rule } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import type { SourcePolicyTask } from "../packages/contracts/src/source-policy-tasks.js";
import { ruleKey, sourcePolicyForNode, sourcePolicyManagedRulesForNode, uniqueRules } from "./bird-source-policy.js";
import { fail } from "./errors.js";
import { sshEndpoint } from "./ssh-targets.js";

/** Only old selectors are durable. The desired state always comes from inventory. */
export interface PendingPolicyTask extends Omit<SourcePolicyTask, "action" | "blockedReason" | "canConfirm"> {
  target: string;
  retired: boolean;
  previousRules: Rule[];
}

const MAX_TASKS = 2048;
const MAX_TASK_BYTES = 4 * 1024 * 1024;

function targetLabel(node: ManagedNode): string {
  if (node.transport === "local") return `本机 ${node.name} · ${node.routerId} · ${node.mainConfigPath}`;
  return `SSH ${sshEndpoint(node)!.slice(4)} · ${node.routerId}`;
}

/** Multiple BIRD instances on the same host use the same Linux rule table. */
export function endpoint(node: ManagedNode): string {
  return createHash("sha256").update(sshEndpoint(node) ?? node.transport).digest("hex");
}

export function matchesTarget(task: PendingPolicyTask, node: ManagedNode): boolean {
  return !task.retired && node.transport !== "agent" && task.nodeId === node.id && task.target === endpoint(node);
}

function applies(policy: SourcePolicyEgress | undefined, node: ManagedNode): policy is SourcePolicyEgress {
  return !!policy && resourceAppliesToNode(policy, node.id);
}

function owned(policy: SourcePolicyEgress | undefined, node: ManagedNode): Rule[] {
  return policy?.enabled && applies(policy, node) ? sourcePolicyManagedRulesForNode([policy], node) : [];
}

export function executionBlock(node: ManagedNode, inventory: Inventory, tasks: PendingPolicyTask[]): string | null {
  if (node.transport === "agent") return null;
  const target = endpoint(node);
  if (inventory.nodes.some(other => other.id !== node.id && endpoint(other) === target)) {
    return "同一主机有多个受管 BIRD 实例，共用系统规则和服务。请核对全部实例，勿直接卸载共享服务。切换管理方式前，请移出该主机全部实例并确认清理任务。";
  }
  if (tasks.some(task => task.retired && task.target === target)) {
    return "此地址仍有原节点的手动任务，请先核对并确认原节点的规则和旧服务，再重新读取当前计划。";
  }
  return null;
}

export function summarizeTask(task: PendingPolicyTask, inventory: Inventory, tasks: PendingPolicyTask[]): SourcePolicyTask {
  const node = inventory.nodes.find(item => item.id === task.nodeId);
  const resource = inventory.sourcePolicies.find(item => item.id === task.resourceId);
  const historical = !node ? "原节点已移除，请在原设备上人工核对历史规则。"
    : !matchesTarget(task, node) ? "节点身份或管理方式已改变，不能对当前节点执行旧任务。请在原设备上人工核对。"
    : task.operation === "delete" && resource ? "映射编号已重新使用，请人工核对原映射的历史规则。"
    : null;
  const blockedReason = historical ?? executionBlock(node!, inventory, tasks);
  const active = !historical && node && resource?.enabled && applies(resource, node) && sourcePolicyForNode(resource, node);
  const canConfirm = !!historical || !blockedReason || (!active && !tasks.some(other => other.retired && other.target === task.target));
  const { id, taskRevision, resourceId, resourceLabel, nodeId, nodeName, management, operation, updatedAt } = task;
  return {
    id, taskRevision, resourceId, nodeId, management, operation, updatedAt,
    targetLabel: task.targetLabel,
    nodeName: !historical && node ? node.name : nodeName,
    resourceLabel: !historical && resource ? resource.label : resourceLabel,
    action: active ? "apply" : "cleanup", blockedReason, canConfirm,
  };
}

export function assertTaskCapacity(tasks: PendingPolicyTask[]): void {
  if (tasks.length > MAX_TASKS || Buffer.byteLength(JSON.stringify({ version: 1, tasks })) > MAX_TASK_BYTES) {
    fail(409, "源地址出口手动任务超过存储上限，请先完成并确认已有任务", "SOURCE_POLICY_TASK_LIMIT");
  }
}

/** One transition can both retire an endpoint and start work on its replacement. */
interface Transition {
  node: ManagedNode;
  before?: ManagedNode;
  after?: ManagedNode;
  promotion?: boolean;
}

function transitions(before: Inventory, after: Inventory): Transition[] {
  const nextNodes = new Map(after.nodes.map(node => [node.id, node]));
  const result: Transition[] = [];
  for (const node of before.nodes) {
    if (node.transport === "agent") continue;
    const next = nextNodes.get(node.id);
    if (!next || endpoint(node) !== endpoint(next)) {
      result.push({ node, before: node, promotion: next?.transport === "agent" });
    } else {
      result.push({ node: next, before: node, after: next });
      nextNodes.delete(node.id);
    }
  }
  for (const node of nextNodes.values()) if (node.transport !== "agent") result.push({ node, after: node });
  return result;
}

export function policyTransitions(before: Inventory, after: Inventory): Transition[] {
  const nodes = transitions(before, after);
  if (!nodes.length) return [];
  if (!isDeepStrictEqual(before.sourcePolicies, after.sourcePolicies)
      || !isDeepStrictEqual(before.kernelProtocols, after.kernelProtocols)) return nodes;
  // Ignore unrelated deployments. Retire an old endpoint even if its last
  // mapping has already been deleted and only the pending tasks remain.
  return nodes.filter(item => !item.after || ((after.sourcePolicies.length || after.kernelProtocols.length) &&
    (!item.before || item.before.igpAddress !== item.after.igpAddress)));
}

/** Merge every unconfirmed generation. Acknowledgement is the only operation
 * allowed to forget selectors, even when a mapping leaves and re-enters scope. */
export function mergePolicyHistory(
  before: Inventory, after: Inventory, revision: number, nodes: Transition[], tasks: PendingPolicyTask[],
): boolean {
  const old = new Map(before.sourcePolicies.map(item => [item.id, item]));
  const current = new Map(after.sourcePolicies.map(item => [item.id, item]));
  const ids = new Set([...old.keys(), ...current.keys()]);
  const live = new Map<string, PendingPolicyTask>();
  const updatedAt = new Date().toISOString();
  const versions = new Map(tasks.map(task => [task.id, Math.max(task.taskRevision + 1, revision)]));
  let changed = false;
  const retired = new Set(nodes.filter(item => !item.after).map(item => item.node.id));
  for (const task of tasks) {
    if (old.has(task.resourceId) && !current.has(task.resourceId)) {
      task.operation = "delete";
      task.updatedAt = updatedAt;
      task.taskRevision = versions.get(task.id)!;
      changed = true;
    }
    if (task.retired) continue;
    if (current.has(task.resourceId) && !old.has(task.resourceId)) {
      fail(409, "该映射编号仍有待确认任务，请刷新配置后重新预检", "STATE_CONFLICT");
    }
    live.set(task.target + ":" + task.nodeId + ":" + task.resourceId, task);
    if (retired.has(task.nodeId)) {
      // Never reactivate a retired task even if the same address and ID return.
      Object.assign(task, { retired: true, taskRevision: versions.get(task.id), updatedAt });
      changed = true;
    }
  }
  let addedBytes = 0;
  for (const step of nodes) {
    const target = endpoint(step.node);
    if (step.promotion) {
      if (tasks.some(task => task.target === target)) {
        fail(409, "原 SSH 节点还有手动规则或旧服务待核对，请先完成并确认手动任务，再切换到 Agent", "SOURCE_POLICY_TASK_PENDING");
      }
      const owners = before.nodes.filter(node => endpoint(node) === target);
      if (owners.length > 1 && before.sourcePolicies.some(policy => owners.some(node => applies(policy, node)))) {
        fail(409, "同一 SSH 主机有多个受管实例使用源地址出口，请先移除它们的映射并核对旧系统规则，再切换到 Agent", "SOURCE_POLICY_TARGET_BLOCKED");
      }
      continue;
    }
    for (const id of ids) {
      const previous = old.get(id);
      const next = current.get(id);
      const pending = live.get(target + ":" + step.node.id + ":" + id);
      if (!pending && !(step.before && applies(previous, step.before)) && !(step.after && applies(next, step.after))) continue;
      if (step.before && step.after && step.before.igpAddress === step.after.igpAddress && isDeepStrictEqual(previous, next)) continue;
      const prior = step.before ? owned(previous, step.before) : [];
      const desired = step.after ? owned(next, step.after) : [];
      // Old controller versions could install a whole-node helper for a
      // disabled or entirely local mapping. Retire its unit on scope exit.
      const retireUnit = step.before && step.before.mainConfigPath !== "/etc/bird.conf" && applies(previous, step.before)
        && (!step.after || !applies(next, step.after) || (previous.enabled && !next.enabled));
      if (!pending && !retireUnit && isDeepStrictEqual(prior.map(ruleKey), desired.map(ruleKey))) continue;
      const item = next ?? previous!;
      const task: PendingPolicyTask = {
        id: pending?.id ?? "task_" + randomBytes(16).toString("hex"),
        taskRevision: pending ? versions.get(pending.id)! : revision, updatedAt, target, retired: !step.after,
        targetLabel: pending?.targetLabel ?? targetLabel(step.node),
        resourceId: id, resourceLabel: item.label, nodeId: step.node.id, nodeName: step.node.name,
        management: step.node.transport === "local" ? "local" : "manual",
        operation: !next ? "delete" : previous ? "update" : "create",
        previousRules: uniqueRules([...(pending?.previousRules ?? []), ...prior]),
      };
      if (pending) Object.assign(pending, task);
      else tasks.push(task);
      changed = true;
      addedBytes += Buffer.byteLength(JSON.stringify(task));
      if (addedBytes > MAX_TASK_BYTES || tasks.length > MAX_TASKS) assertTaskCapacity(tasks);
    }
  }
  if (changed) assertTaskCapacity(tasks);
  return changed;
}
