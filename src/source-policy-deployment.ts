import { isDeepStrictEqual } from "node:util";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { SourcePolicyRuleInstruction } from "../packages/contracts/src/api.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { assertAgentRuleBudget, MAX_MANAGED_IP_RULES, sourcePolicyManagedRules, sourcePolicyManagedRulesForNode } from "./bird-source-policy.js";
import { fail } from "./errors.js";
import { agentSupports, executeNodeRpc } from "./node-executor.js";
import { RULE_TRANSACTION_METHOD } from "./agent-protocol.js";
import type { ActiveDeploymentJournal, DeploymentDirection } from "./deployment-journal.js";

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
  assertAgentRuleBudget(agent, newRules.length);
  const useSavedRules = oldRules.length > MAX_MANAGED_IP_RULES;
  if (useSavedRules && previous?.transport !== "agent") assertAgentRuleBudget(agent, oldRules.length);
  return {
    node: agent,
    useSavedRules,
    forward: { removeRules: oldRules, rules: newRules },
    rollback: { removeRules: newRules, rules: oldRules },
  };
}

export type SourcePolicyChange = NonNullable<ReturnType<typeof sourcePolicyChange>>;

/** Pin the selected protocol in the journal. Recovery must never silently
 * switch from a snapshot to an inverse request after a reconnect. */
export function planRuleTransaction(change: SourcePolicyChange): boolean {
  const capable = agentSupports(change.node.id, RULE_TRANSACTION_METHOD);
  if (change.useSavedRules && !capable) fail(409, "旧库存超过 4096 条规则，需升级 Agent 并确认原规则快照后再整改", "AGENT_UPGRADE_REQUIRED");
  return capable;
}

export class RulesNotStarted extends Error {
  readonly code = "IP_RULES_NOT_STARTED";
  readonly status = 502;
}

export async function deploySourcePolicyRules(
  change: SourcePolicyChange, direction: DeploymentDirection, plan: ActiveDeploymentJournal,
): Promise<void> {
  const transactional = plan.ruleTransactionNodeIds?.includes(change.node.id);
  if (!transactional && change.useSavedRules) fail(409, "旧部署超过规则上限，拒绝截断回滚规则", "IP_RULE_LIMIT");
  const result = transactional
    ? await executeNodeRpc(change.node, RULE_TRANSACTION_METHOD, {
      deploymentId: plan.id, direction,
      ...change.forward, ...(change.useSavedRules && { useSavedRules: true, removeRules: [] }),
    }, 60_000)
    : await executeNodeRpc(change.node, "network.ip_rules", change[direction], 60_000);
  if (!result.ok && direction === "forward" && result.code === "IP_RULES_NOT_STARTED") {
    throw new RulesNotStarted(result.stderr || "节点在修改系统规则前拒绝了请求");
  }
  if (!result.ok) fail(502, result.stderr || result.stdout || `${change.node.name} 的 Agent 系统规则下发失败`, String(result.code ?? "IP_RULES_FAILED"));
}
