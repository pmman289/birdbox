import type { SourcePolicyManualPlan } from "@birdbox/contracts/api";

export type PlanField = "applyScript" | "cleanupScript" | "systemdUnit" | "systemdInstallScript";

/** Discard executable payloads from both automatic sketches and preflight.
 * Only mutation receipts and independently read plans can populate commands. */
export function planSummary(plan: SourcePolicyManualPlan) {
  const { resourceId, nodeId, nodeName, management, warning, birdConfig } = plan;
  return { resourceId, nodeId, nodeName, management, warning, birdConfig, rules: plan.managedRules.length };
}

export function verifiedPlans(
  plans: readonly SourcePolicyManualPlan[],
  id: string,
  operation: "save" | "delete" | "reconcile",
) {
  const result = new Map<string, SourcePolicyManualPlan>();
  for (const plan of plans) {
    if (!id || plan.resourceId !== id || !plan.nodeId || result.has(plan.nodeId)) return null;
    if (plan.management !== "agent") {
      const valid = operation === "save"
        ? plan.operation === "create" || plan.operation === "update"
        : plan.operation === operation;
      if (!valid) return null;
    }
    result.set(plan.nodeId, plan);
  }
  return result;
}
