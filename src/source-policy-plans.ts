import type { SourcePolicyManualPlan, SourcePolicyRuleInstruction } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import type { SourcePolicyRuleChange, SourcePolicyTask, SourcePolicyTaskDetail } from "../packages/contracts/src/source-policy-tasks.js";
import {
  renderSourcePolicyEgress, ruleKey, sourcePolicyForNode, sourcePolicyManagedRulesForNode, sourcePolicyManualPlan, uniqueRules,
} from "./bird-source-policy.js";
import { fail } from "./errors.js";
import { endpoint, executionBlock, matchesTarget, summarizeTask, type PendingPolicyTask } from "./source-policy-history.js";

export function activeOn(state: Inventory, nodeId: string) {
  return state.sourcePolicies.filter(item => item.enabled && resourceAppliesToNode(item, nodeId));
}

function rulesOn(state: Inventory, node: ManagedNode) {
  if (node.transport === "agent") return sourcePolicyManagedRulesForNode(activeOn(state, node.id), node);
  const target = endpoint(node);
  return uniqueRules(state.nodes.filter(owner => owner.transport === node.transport && endpoint(owner) === target)
    .flatMap(owner => sourcePolicyManagedRulesForNode(activeOn(state, owner.id), owner)));
}

function birdConfig(state: Inventory, current: SourcePolicyEgress | null, node: ManagedNode): string {
  if (!current?.enabled || !resourceAppliesToNode(current, node.id)) return "";
  const scoped = sourcePolicyForNode(current, node);
  if (!scoped) return "";
  const names = current.internalDefineIds.map(id => {
    const define = state.defines.find(item => item.id === id);
    if (!define || define.type !== "cidr4") fail(409, `源地址出口映射引用的 Define ${id} 不可用`);
    return define.name;
  });
  return renderSourcePolicyEgress(scoped, names);
}

function difference(rules: SourcePolicyRuleInstruction[], baseline: SourcePolicyRuleInstruction[]) {
  const keep = new Set(baseline.map(ruleKey));
  return rules.filter(item => !keep.has(ruleKey(item)));
}

export function sourcePolicyPlans(
  state: Inventory, current: SourcePolicyEgress | null, previous: SourcePolicyEgress | null,
  operation: SourcePolicyManualPlan["operation"],
  options: { tasks?: PendingPolicyTask[]; previewOf?: Inventory; nodeId?: string | null } = {},
) {
  const manualPlans: SourcePolicyManualPlan[] = [];
  const ruleChanges: SourcePolicyRuleChange[] = [];
  const resourceId = current?.id ?? previous!.id;
  const tasks = options.tasks ?? [];
  const pending = tasks.filter(task => task.resourceId === resourceId);
  const manualTasks: SourcePolicyTask[] = options.previewOf ? [] : pending.map(task => summarizeTask(task, state, tasks));
  for (const node of state.nodes) {
    if (options.nodeId && node.id !== options.nodeId) continue;
    if (!(current && resourceAppliesToNode(current, node.id)) && !(previous && resourceAppliesToNode(previous, node.id))) continue;
    const task = pending.find(item => matchesTarget(item, node));
    const blocked = executionBlock(node, state, tasks);
    if (operation === "reconcile" && blocked) fail(409, blocked, "SOURCE_POLICY_TARGET_BLOCKED");
    const desired = rulesOn(state, node);
    const plan = sourcePolicyManualPlan(node, current, previous, operation,
      birdConfig(state, current, node), desired, state.sourcePolicies, { task, preview: !!options.previewOf || !!blocked });
    if (blocked) plan.warning = blocked;
    manualPlans.push(plan);
    if (options.previewOf) {
      // Agent deployments replace a whole node set. Compare the actual rule
      // keys, not group labels or list positions. A manual action must also
      // include older, unacknowledged removals that might still be installed.
      const existing = rulesOn(options.previewOf, node);
      const addRules = difference(plan.managedRules, existing);
      ruleChanges.push({
        resourceId, nodeId: node.id, nodeName: node.name, management: plan.management,
        retainedCount: plan.managedRules.length - addRules.length,
        addRules,
        removeRules: plan.management === "agent" ? difference(existing, desired) : plan.removeManagedRules,
      });
    }
    if (operation === "reconcile") break;
  }
  return { manualPlans, manualTasks, ruleChanges };
}

export function taskDetail(inventory: Inventory, inventoryRevision: number, pending: PendingPolicyTask, tasks: PendingPolicyTask[]): SourcePolicyTaskDetail {
  const task = summarizeTask(pending, inventory, tasks);
  const detail = { inventoryRevision, task, previousRules: pending.previousRules };
  if (task.blockedReason) return { ...detail, plan: null };
  const node = inventory.nodes.find(item => item.id === task.nodeId)!;
  const resource = inventory.sourcePolicies.find(item => item.id === task.resourceId) ?? null;
  const plan = sourcePolicyManualPlan(node, resource, null, task.operation,
    birdConfig(inventory, resource, node), rulesOn(inventory, node), inventory.sourcePolicies, { task: pending });
  return { ...detail, plan };
}
