import type { ChannelPolicy, PolicyDefine, PolicyFilter } from "@birdbox/contracts/inventory";
import { blockedPolicySteps } from "../../../../packages/contracts/src/policy-order.js";

export const MAX_FUNCTION_STEPS = 16;

/** Preserve the relative order of all steps, including an explicitly moved
 * system policy. User-picked and newly created Functions follow the same rule. */
export function insertFunction(policy: ChannelPolicy, id: string): ChannelPolicy {
  if (!id || policy.steps.some(step => step.type === "function" && step.functionId === id)) return policy;
  if (policy.steps.filter(step => step.type === "function").length >= MAX_FUNCTION_STEPS) return policy;
  const steps = [...policy.steps];
  const index = steps.findIndex(step => step.type === "form");
  steps.splice(index < 0 ? steps.length : index, 0, { type: "function", functionId: id, action: "execute" });
  if (index < 0) steps.push({ type: "form" });
  return { ...policy, steps, mode: "combined", filterId: null, inlineFilterSource: null };
}

export function policySummary(
  policy: ChannelPolicy, direction: "import" | "export",
  defines: PolicyDefine[], defineId: string | null, filters: PolicyFilter[],
): string {
  if (policy.mode === "custom") {
    if (policy.inlineFilterSource != null) {
      const source = policy.inlineFilterSource.trim();
      return source ? `当前项 Filter · ${source.split("\n").length} 行` : "当前项 Filter · 待填写";
    }
    return "Filter · " + (filters.find(f => f.id === policy.filterId)?.name ?? (policy.filterId ? "引用不可用" : "尚未选择"));
  }
  if (blockedPolicySteps(policy)) return "步骤顺序有误 · 部分 Function 不会执行";
  const count = policy.steps.filter(step => step.type === "function").length;
  const action = policy.formAction === "none" ? (direction === "import" ? "禁止接收" : "禁止发布")
    : policy.formAction === "cidr" ? "指定前缀 · " + (defines.find(d => d.id === defineId)?.name ?? (defineId ? "引用不可用" : "尚未选择"))
      : direction === "import" ? "接收全部" : "发布全部";
  return count ? `${count} 个 Function · ${action}` : action;
}

/** Parse colon-separated decimal fields strictly. Number("") and Number("0x10")
 * would otherwise reinterpret malformed community parts as real attributes. */
export function parseCommunities(text: string, large: boolean): string[] {
  const values = text.split(/[\n,]+/).map(value => value.trim()).filter(Boolean);
  if (!values.length) throw new Error("至少填写一个 Community");
  const max = large ? 4294967295 : 65535;
  const expected = large ? 3 : 2;
  return values.map(value => {
    const parts = value.split(":").map(part => part.trim());
    if (parts.length !== expected || parts.some(part => !/^\d+$/.test(part) || Number(part) > max)) {
      throw new Error(`${large ? "Large" : "Standard"} Community 格式不合法，请检查 ${value}`);
    }
    return `(${parts.map(Number).join(", ")})`;
  });
}
