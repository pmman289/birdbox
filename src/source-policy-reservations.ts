import type { Inventory, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import type { SourcePolicyRuleInstruction as Rule } from "../packages/contracts/src/api.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { ruleKey, SOURCE_POLICY_PRIORITY_WIDTH, sourcePolicyManagedRulesForNode } from "./bird-source-policy.js";
import { sourceRange } from "./bird-source-selectors.js";
import { fail } from "./errors.js";
import { endpoint, type PendingPolicyTask } from "./source-policy-history.js";

/** Reserve physical selectors even after a target is retired. Reusing its
 * address or changing the controller's node ID does not clean Linux rules. */
export function reservedRules(state: Inventory, tasks: PendingPolicyTask[], previous: SourcePolicyEgress | null) {
  const byNode = new Map<string, Rule[]>();
  const byTarget = new Map<string, Rule[]>();
  for (const task of tasks) {
    const rules = byTarget.get(task.target) ?? [];
    rules.push(...task.previousRules);
    byTarget.set(task.target, rules);
  }
  for (const node of state.nodes) {
    if (node.transport === "agent") continue;
    const target = endpoint(node);
    const rules = byTarget.get(target) ?? [];
    if (previous?.enabled && resourceAppliesToNode(previous, node.id)) {
      rules.push(...sourcePolicyManagedRulesForNode([previous], node));
    }
    byTarget.set(target, rules);
    byNode.set(node.id, rules);
  }
  return byNode;
}

function reserved(node: string, label: string, field: string): never {
  fail(409, `节点“${node}”的${field}仍可能被“${label}”的旧源规则使用。请改用空闲编号，或先停用原映射、清理并确认手动任务后再启用。`,
    "SOURCE_POLICY_RULE_RESERVED");
}

type Selector = ReturnType<typeof sourceRange> & { table: number };

// Active prefixes in one node's inventory are disjoint. A stale broad rule
// can still outrank a newly issued sub-prefix even with a different priority.
function conflictingSource(selectors: Selector[], rule: Rule) {
  const old = sourceRange(rule.source!);
  let low = 0, high = selectors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (selectors[mid]!.end <= old.start) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < selectors.length && selectors[i]!.start < old.end; i++) {
    if (selectors[i]!.table !== rule.table) return selectors[i]!.source;
  }
}

/** Check the candidate together with the history it is about to create.
 * A stale matching rule immediately follows a new default installed in its
 * table, even before an operator opens the manual task. */
export function assertManualReservations(state: Inventory, tasks: PendingPolicyTask[]): void {
  if (!tasks.length) return;
  for (const node of state.nodes) {
    if (node.transport === "agent") continue;
    const target = endpoint(node);
    const pending = tasks.filter(task => task.target === target);
    if (!pending.length) continue;
    const kernels = new Set(state.kernelProtocols.filter(resource =>
      resource.enabled && resource.ipv4 && resourceAppliesToNode(resource, node.id)).map(item => item.table));
    const policies = state.sourcePolicies.filter(item => item.enabled && resourceAppliesToNode(item, node.id));
    const tables = new Map<number, { id: string; gateway: string }>();
    const current = new Set<string>();
    const selectors: Selector[] = [];
    const blocks: Array<{ id: string; first: number }> = [];
    for (const policy of policies) {
      const rules = sourcePolicyManagedRulesForNode([policy], node);
      if (!rules.length) continue;
      blocks.push({ id: policy.id, first: policy.rulePriorityBase });
      for (const rule of rules) {
        if (rule.kind !== "source") continue;
        current.add(ruleKey(rule));
        selectors.push({ ...sourceRange(rule.source!), table: rule.table });
        tables.set(rule.table, { id: policy.id, gateway: rule.egressAddress });
      }
    }
    selectors.sort((a, b) => a.start - b.start);
    for (const task of pending) {
      for (const old of task.previousRules) {
        if (old.kind !== "source") continue;
        if (kernels.has(old.table)) reserved(node.name, task.resourceLabel, "内核路由表 " + old.table);
        // An intentional handoff must retain the exact selector, priority
        // and table. A partial transfer still checks every unclaimed prefix.
        if (current.has(ruleKey(old))) continue;
        const owner = tables.get(old.table);
        if (owner && (owner.id !== task.resourceId || owner.gateway !== old.egressAddress)) {
          reserved(node.name, task.resourceLabel, "内核路由表 " + old.table);
        }
        const conflict = owner && conflictingSource(selectors, old);
        if (conflict) {
          fail(409, `节点“${node.name}”的源 CIDR ${conflict} 与旧规则 ${old.source} 重叠，旧表 ${old.table} 仍在使用。请先清理并确认“${task.resourceLabel}”的手动任务。`,
            "SOURCE_POLICY_RULE_RESERVED");
        }
        if (blocks.some(({ id, first }) => id !== task.resourceId && old.priority >= first
            && old.priority < first + SOURCE_POLICY_PRIORITY_WIDTH)) {
          reserved(node.name, task.resourceLabel, "规则优先级 " + old.priority);
        }
      }
    }
  }
}
