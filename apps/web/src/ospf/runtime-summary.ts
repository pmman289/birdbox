import type {
  OspfNeighborRuntime, OspfProtocolRuntime, OspfRouteRuntime, OspfRuntimeResult, OspfVersionRuntime,
} from "@birdbox/contracts/api";
import type { OspfNodeConfig, OspfVersion } from "@birdbox/contracts/inventory";
import { ospfNeighborState, representativeOspfState } from "../../../../packages/contracts/src/ospf-neighbor.js";

export type RuntimeTone = "up" | "warn" | "waiting" | "off";
export interface VersionHealth {
  label: string;
  tone: RuntimeTone;
  reason?: string;
}

export interface RuntimeSummary {
  error: string | null;
  versions: { v2: VersionHealth; v3: VersionHealth };
  neighbors: number;
  routes: number;
  hasRoutes: boolean;
  neighborDetails: OspfNeighborRuntime[];
  routeDetails: OspfRouteRuntime[];
  routesTruncated: boolean;
  protocols?: { v2?: OspfProtocolRuntime; v3?: OspfProtocolRuntime };
}

export interface NodeHealth {
  id: string;
  name: string;
  tone: RuntimeTone;
  label: string;
  reason: string;
  counts?: { neighbors: number; routes: number | null };
}

const off: VersionHealth = { tone: "off", label: "未启用" };
const unobserved: VersionHealth = { tone: "waiting", label: "未采集" };
const warn = (label: string, reason = label): VersionHealth => ({ tone: "warn", label, reason });
const protocolAlerts = {
  disabled: "协议已停用", down: "协议未运行", start: "协议启动中", not_configured: "未配置",
  error: "协议检查失败", unknown: "协议状态未知",
};

/** A running protocol may have no neighbors. Conversely a Full neighbor
 * alone cannot prove the protocol or the remaining neighbors are healthy. */
export function inspectVersion(version: OspfVersionRuntime, rows: readonly OspfNeighborRuntime[]): VersionHealth {
  const protocol = version.protocol;
  const errors = [version.error, protocol?.error].filter(Boolean);
  if (errors.length) return warn("检查失败", errors.join(" · "));
  if (protocol && protocol.state !== "up") return warn(protocolAlerts[protocol.state] ?? "协议状态未知");
  if (version.configured === false) return warn("未配置");
  const pending = rows.filter(row => ospfNeighborState(row.state) === "pending");
  if (pending.length) {
    const first = pending[0]!;
    return warn(first.state || "邻居状态未知",
      first.routerId + " · " + first.interface + " · " + (first.state || "未知") +
      (pending.length > 1 ? "，共 " + pending.length + " 个邻居待检查" : ""));
  }
  const state = representativeOspfState(rows.map(row => row.state)) ?? version.state;
  if (!rows.length && !version.neighbors && !state) {
    return version.configured || protocol ? warn("零邻居", "协议运行中，当前没有邻居") : unobserved;
  }
  if (!state) return unobserved;
  if (ospfNeighborState(state) === "pending" && !/^(up|established)$/i.test(state)) return warn(state);
  if (!rows.length && !version.neighbors) return warn("零邻居", "协议运行中，当前没有邻居");
  return { label: state, tone: "up" };
}

export function summarizeRuntime(runtime: OspfRuntimeResult, configured: readonly OspfVersion[] = ["ospfv2", "ospfv3"]): RuntimeSummary {
  const v2 = configured.includes("ospfv2") ? runtime.v2 : undefined;
  const v3 = configured.includes("ospfv3") ? runtime.v3 : undefined;
  const neighborDetails = (runtime.neighbors ?? []).filter(item => configured.includes(item.version));
  const adjacencies = new Set(neighborDetails.map(item => JSON.stringify([item.routerId, item.interface])));
  return {
    versions: {
      v2: v2 ? inspectVersion(v2, neighborDetails.filter(item => item.version === "ospfv2")) : off,
      v3: v3 ? inspectVersion(v3, neighborDetails.filter(item => item.version === "ospfv3")) : off,
    },
    error: runtime.error || (runtime.reachable === false ? "节点不可达" : null) || v2?.error || v3?.error || null,
    neighbors: Math.max(adjacencies.size, v2?.neighbors ?? 0, v3?.neighbors ?? 0),
    routes: (v2?.routes ?? 0) + (v3?.routes ?? 0),
    hasRoutes: v2?.routes != null || v3?.routes != null,
    neighborDetails,
    routeDetails: (runtime.routes ?? []).filter(item => configured.includes(item.version)),
    routesTruncated: runtime.routesTruncated === true,
    protocols: { v2: v2?.protocol, v3: v3?.protocol },
  };
}

/** Evaluate applied members only. Local changes and stored drafts do not
 * enable or disable a running version until the domain is deployed. */
export function nodeHealth(
  node: { id: string; name: string }, applied: OspfNodeConfig | undefined,
  runtime?: RuntimeSummary, loadError = "",
): NodeHealth {
  const nodeState = (tone: RuntimeTone, label: string, reason = ""): NodeHealth => ({
    id: node.id, name: node.name, tone, label, reason,
  });
  if (!applied) return nodeState("off", "尚未应用");
  if (!applied.enabled) return nodeState("off", "已停用");
  if (loadError) return nodeState("warn", "读取失败", loadError);
  if (!runtime) return nodeState("waiting", "未采集");
  const { v2, v3 } = runtime.versions;
  const checks = [{ label: "OSPFv2", result: v2 }, { label: "OSPFv3", result: v3 }];
  const reasons = checks.filter(item => item.result.reason).map(item => item.label + " · " + item.result.reason);
  if (runtime.error && !reasons.some(item => item.includes(runtime.error!))) reasons.unshift(runtime.error);
  const waiting = checks.some(item => item.result.tone === "waiting");
  const result = reasons.length
    ? nodeState("warn", runtime.error ? "读取失败" : "需关注", reasons.join("，"))
    : waiting ? nodeState("waiting", "未采集") : nodeState("up", "运行正常");
  if (!runtime.error || checks.some(item => item.result.tone === "up")) {
    result.counts = { neighbors: runtime.neighbors, routes: runtime.hasRoutes ? runtime.routes : null };
  }
  return result;
}

export function areaCount(summary: RuntimeSummary): number | "未知" {
  const protocols = [summary.protocols?.v2, summary.protocols?.v3]
    .filter((protocol): protocol is OspfProtocolRuntime => !!protocol && protocol.state !== "not_configured");
  if (!protocols.length || protocols.some(protocol => !protocol.areasAvailable)) return "未知";
  return new Set(protocols.flatMap(protocol => protocol.areas.map(area => area.area))).size;
}
