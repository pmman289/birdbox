import type { BgpSession, ChannelPolicy, Inventory } from "@birdbox/contracts/inventory";
import { policySummary } from "./channel-policy";

export interface SessionChange { field: string; previous: string; next: string }
type Resources = Pick<Inventory, "functions" | "defines" | "filters">;

export function policyText(policy: ChannelPolicy, direction: "import" | "export", define: string | null, inventory: Resources) {
  if (policy.mode !== "combined" || policy.steps.length < 2) {
    return policySummary(policy, direction, inventory.defines, define, inventory.filters);
  }
  const form = policySummary({ ...policy, mode: "form", steps: [] }, direction, inventory.defines, define, inventory.filters);
  const actions = { reject: "拒绝", accept: "放行", execute: "仅执行" };
  return policy.steps.map((step, index) => {
    const action = step.type === "form" ? form
      : (inventory.functions.find(item => item.id === step.functionId)?.name ?? step.functionId) + " / " + actions[step.action];
    return (index + 1) + ". " + action;
  }).join("，");
}

function comparable(policy: ChannelPolicy | undefined) {
  if (policy?.mode === "form" || (policy?.mode === "combined" && policy.steps.length === 1 && policy.steps[0]?.type === "form")) {
    return policy.formAction;
  }
  return JSON.stringify(policy);
}

const valueText = (value: string | number | boolean | null | undefined) =>
  value === undefined ? "未配置" : value == null ? "自动选择" : typeof value === "boolean" ? (value ? "启用" : "停用") : String(value);

/** Use only non-sensitive fields from the reviewed session. Never echo raw
 * filters, authentication material or arbitrary advanced options here. */
export function sessionChanges(old: BgpSession | null, next: BgpSession, inventory: Resources) {
  const rows: SessionChange[] = [], broader: string[] = [], checkScope: string[] = [];
  for (const [key, field] of [
    ["enabled", "会话状态"], ["protocolName", "协议名称"], ["localAddress", "本地地址"],
    ["localPort", "本地端口"], ["localAsn", "本地 ASN"],
  ] as const) {
    if (old?.[key] !== next[key]) rows.push({ field, previous: valueText(old?.[key]), next: valueText(next[key]) });
  }
  for (const family of ["ipv4", "ipv6"] as const) {
    const from = old?.channels[family], to = next.channels[family];
    const label = family === "ipv4" ? "IPv4" : "IPv6";
    if (from?.enabled !== to.enabled) {
      rows.push({ field: label + " 通道", previous: valueText(from?.enabled), next: valueText(to.enabled) });
    }
    if (!to.enabled) continue;
    for (const direction of ["import", "export"] as const) {
      const inbound = direction === "import";
      const key = inbound ? "importPolicy" : "exportPolicy";
      const before = from?.[key], policy = to[key];
      const field = label + (inbound ? " 导入" : " 导出");
      const unchanged = from?.enabled && comparable(before) === comparable(policy)
        && (inbound || from.exportDefineId === to.exportDefineId);
      if (!inbound && next.enabled && (!old?.enabled || !unchanged)) {
        const wasAll = old?.enabled && from?.enabled && before?.mode !== "custom" && before?.formAction === "all";
        const hadSteps = before?.mode === "combined" && before.steps.some(step => step.type === "function");
        const hasSteps = policy.mode === "combined" && policy.steps.some(step => step.type === "function");
        if (policy.mode !== "custom" && policy.formAction === "all" && (!wasAll || (hadSteps && !hasSteps))) {
          broader.push(label);
        } else if ((!wasAll || hadSteps) && (policy.mode === "custom" || policy.formAction === "cidr" || hasSteps)) {
          // A different list or filter may widen or narrow the permitted set.
          // The inventory alone cannot establish a live route count.
          checkScope.push(label);
        }
      }
      if (unchanged) continue;
      const previous = before && from?.enabled ? policyText(before, direction, from.exportDefineId, inventory) : from ? "通道已停用" : "未配置";
      const nextText = policyText(policy, direction, to.exportDefineId, inventory);
      rows.push({ field, previous, next: nextText + (previous === nextText ? "（规则内容已修改）" : "") });
    }
    if (!from) continue;
    const other = (channel: typeof from) => {
      const { enabled, exportDefineId, importPolicy, exportPolicy, ...rest } = channel;
      return JSON.stringify(rest);
    };
    if (other(from) !== other(to)) rows.push({ field: label + " 通道参数", previous: "原配置", next: "已修改，详见差异" });
  }
  if (old && JSON.stringify(old.bgp) !== JSON.stringify(next.bgp)) {
    rows.push({ field: "BGP 高级参数", previous: "原配置", next: "已修改，详见差异" });
  }
  return { rows, broader, checkScope };
}
