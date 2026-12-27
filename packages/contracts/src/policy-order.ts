import type { ChannelPolicy } from "./inventory.js";

/** Only the unconditional system action ends execution. A CIDR match and
 * function predicates can fall through, so never reorder them automatically. */
export function blockedPolicySteps(policy: ChannelPolicy) {
  if (policy.mode !== "combined" || policy.formAction === "cidr") return null;
  const index = policy.steps.findIndex(step => step.type === "form");
  if (index < 0 || index === policy.steps.length - 1) return null;
  const action = policy.formAction === "all" ? "接受" : "拒绝";
  const message = `第 ${index + 1} 步系统策略会无条件${action}，后续 ${policy.steps.length - index - 1} 个 Function 无法执行。请将系统策略放在末尾或移除多余步骤。`;
  return { index, message };
}
