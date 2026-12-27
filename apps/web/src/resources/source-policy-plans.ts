import type {
  EditorScopeNode, SourcePolicyManualPlan, SourcePolicyRuleChange, SourcePolicyRuleInstruction,
} from "@birdbox/contracts/api";

export type PlanField = "applyScript" | "cleanupScript" | "systemdUnit" | "systemdInstallScript";
export type PlanOperation = SourcePolicyManualPlan["operation"];
export type Management = SourcePolicyManualPlan["management"];
export type PlanTargets = ReadonlyMap<string, Management>;

export const managementLabels = {
  agent: "Agent 自动下发", local: "本机手工执行系统规则", manual: "旧 SSH 手工",
};

/** Explicit node IDs must resolve in the same editor snapshot. For a scope
 * change include removed nodes too. A deletion only uses the saved scope. */
export function planTargets(nodes: readonly EditorScopeNode[], ...scopes: (readonly string[] | null)[]): PlanTargets {
  const lookup = new Map(nodes.map(node => [node.id, node.transport]));
  const targets = new Map<string, Management>();
  for (const ids of scopes) {
    for (const id of ids ?? lookup.keys()) {
      const transport = lookup.get(id);
      if (!transport) throw new Error("当前版本中找不到节点 " + id + "，请重新核对范围。");
      targets.set(id, transport === "ssh" ? "manual" : transport);
    }
  }
  return targets;
}

export { matchingScope } from "../shared/review-scope";

/** Only non-executable fields may reach a sketch or mutation receipt view. */
export function planSummary(plan: SourcePolicyManualPlan) {
  const { resourceId, nodeId, nodeName, management, warning, birdConfig } = plan;
  return { resourceId, nodeId, nodeName, management, warning, birdConfig, rules: plan.managedRules.length };
}

export function verifiedPlans(
  plans: readonly SourcePolicyManualPlan[],
  id: string,
  operation: PlanOperation,
  expected: PlanTargets,
) {
  if (!id || !Array.isArray(plans) || plans.length !== expected.size) return null;
  const result = new Map<string, SourcePolicyManualPlan>();
  for (const plan of plans) {
    if (!plan || plan.resourceId !== id || !plan.nodeId || result.has(plan.nodeId)
      || !expected.has(plan.nodeId) || expected.get(plan.nodeId) !== plan.management
      || plan.operation !== operation || !Array.isArray(plan.managedRules)) return null;
    result.set(plan.nodeId, plan);
  }
  return result;
}

export function validRules(rules: readonly SourcePolicyRuleInstruction[]): boolean {
  return Array.isArray(rules) && rules.every(rule => rule && Number.isSafeInteger(rule.priority)
    && rule.priority > 0 && Number.isSafeInteger(rule.table) && rule.table > 0
    && (rule.kind === "source" ? !!rule.source && !rule.destination
      : rule.kind === "gateway" && !!rule.destination && !rule.source));
}

/** Never infer rule changes from counts. A CIDR replacement can leave the
 * number of managed rules unchanged, and a gateway can have several users. */
export function verifiedRuleChanges(changes: SourcePolicyRuleChange[], id: string, expected: PlanTargets) {
  if (!id || !Array.isArray(changes) || changes.length !== expected.size) return null;
  const result = new Map<string, SourcePolicyRuleChange>();
  for (const item of changes) {
    if (!item || item.resourceId !== id || !expected.has(item.nodeId) || result.has(item.nodeId)
      || (item.retainedCount !== undefined && (!Number.isSafeInteger(item.retainedCount) || item.retainedCount < 0))
      || item.management !== expected.get(item.nodeId) || !validRules(item.addRules) || !validRules(item.removeRules)) return null;
    result.set(item.nodeId, item);
  }
  return result;
}

export function deleteScopeWarning(targets: PlanTargets): string {
  let local = 0, ssh = 0;
  for (const mode of targets.values()) {
    if (mode === "local") local++;
    else if (mode === "manual") ssh++;
  }
  return local || ssh
    ? `本机 ${local} 个、旧 SSH ${ssh} 个。删除后须核对手工规则任务，未清理的规则可能继续改变流量出口。`
    : "Agent 将同步清理系统规则。";
}
