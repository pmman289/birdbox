import type { RouteDetail, RoutePathEntry, RoutePathResponse } from "@birdbox/contracts/api";

export { routeAddress, diagnosisTarget } from "../../../../packages/contracts/src/prefix-lookup.js";

export function routeSource(route: RouteDetail) {
  return route.summary.match(/\[([A-Za-z_][A-Za-z0-9_]*)(?:\s|\])/)?.[1] ?? null;
}

export function routeAction(route: RouteDetail) {
  const kind = route.summary.trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (kind === "blackhole") return "命中丢弃路由（blackhole）· 若选用此候选，报文将被静默丢弃。";
  if (kind === "unreachable") return "不可达路由（unreachable）· 若选用此候选，将返回不可达错误。";
  if (kind === "prohibit") return "禁止访问路由（prohibit）· 若选用此候选，将拒绝转发。";
  return "";
}

export function routeOutcome(entry: RoutePathEntry) {
  const action = routeAction(entry);
  if (action) return action;
  if (entry.nextHops.length) return entry.nextHops[0]?.address ? "经下一跳转发" : "直连接口";
  return "未解析到下一跳，请核对原始路由信息。";
}

export function noRoute(value: RoutePathResponse) {
  return !value.routes.length && (value.status === "no_match" ||
    (!value.status && (!value.error || value.error === "路由表中没有到达该目标 IP 的路径")));
}

export function checkTime(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "未知";
}
