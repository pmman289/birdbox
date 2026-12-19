import { isDeepStrictEqual } from "node:util";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { SourcePolicyRuleInstruction } from "../packages/contracts/src/api.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { sourcePolicyManagedRules, sourcePolicyManagedRulesForNode } from "./bird-source-policy.js";
import { fail } from "./errors.js";
import { executeNodeRpc } from "./node-executor.js";

function fields({ priority, source, destination, table, kind }: SourcePolicyRuleInstruction) {
  return { priority, source, destination, table, kind };
}

function rulesForNode(inventory: Inventory, node: ManagedNode | undefined) {
  if (!node) return [];
  const active = inventory.sourcePolicies.filter(item => item.enabled && resourceAppliesToNode(item, node.id));
  // SSH nodes could have received legacy rules for local gateways. On promotion
  // clean those rules up, and put them back if the adoption has to roll back.
  const rules = node.transport === "agent" ? sourcePolicyManagedRulesForNode(active, node) : sourcePolicyManagedRules(active);
  return rules.map(fields);
}

/** Source CIDRs and priorities affect Linux routing independently of the BIRD files. */
export function sourcePolicyChange(nodeId: string, before: Inventory, after: Inventory, resync = false) {
  if (!before.sourcePolicies.length && !after.sourcePolicies.length) return null;
  const previous = before.nodes.find(node => node.id === nodeId);
  const next = after.nodes.find(node => node.id === nodeId);
  const agent = next?.transport === "agent" ? next : previous?.transport === "agent" ? previous : null;
  if (!agent) return null;
  const oldRules = rulesForNode(before, previous);
  const newRules = rulesForNode(after, next);
  if (!oldRules.length && !newRules.length) return null;
  if (!resync && previous?.transport === next?.transport && isDeepStrictEqual(oldRules, newRules)) return null;
  return {
    node: agent,
    forward: { removeRules: oldRules, rules: newRules },
    rollback: { removeRules: newRules, rules: oldRules },
  };
}

export type SourcePolicyChange = NonNullable<ReturnType<typeof sourcePolicyChange>>;

export async function deploySourcePolicyRules(change: SourcePolicyChange, direction: "forward" | "rollback"): Promise<void> {
  const result = await executeNodeRpc(change.node, "network.ip_rules", change[direction], 60_000);
  if (!result.ok) fail(502, result.stderr || result.stdout || `${change.node.name} 的 Agent 系统规则下发失败`, String(result.code ?? "IP_RULES_FAILED"));
}
