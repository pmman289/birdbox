import type {
  OspfNeighborRuntime, OspfProtocolRuntime, OspfRouteRuntime, OspfRuntimeResult,
} from "@birdbox/contracts/api";

export interface RuntimeSummary {
  error: string | null;
  v2: string;
  v3: string;
  neighbors: number;
  routes: number;
  neighborDetails: OspfNeighborRuntime[];
  routeDetails: OspfRouteRuntime[];
  routesTruncated: boolean;
  protocols?: { v2?: OspfProtocolRuntime; v3?: OspfProtocolRuntime };
}

export function summarizeRuntime(runtime: OspfRuntimeResult): RuntimeSummary {
  const { v2, v3 } = runtime;
  // A dual-stack neighbour on the same local interface counts once. Parallel
  // links are distinct. Older controllers may send only per-version counts.
  const neighborDetails = runtime.neighbors ?? [];
  const adjacencies = new Set(neighborDetails.map(item => JSON.stringify([item.routerId, item.interface])));
  return {
    v2: v2.state ?? "未配置",
    v3: v3.state ?? "未配置",
    error: runtime.error ?? v2.error ?? v3.error ?? null,
    neighbors: Math.max(adjacencies.size, v2.neighbors, v3.neighbors),
    routes: (v2.routes ?? 0) + (v3.routes ?? 0),
    neighborDetails,
    routeDetails: runtime.routes ?? [],
    routesTruncated: runtime.routesTruncated === true,
    protocols: { v2: v2.protocol, v3: v3.protocol },
  };
}

export function areaCount(summary: RuntimeSummary): number | "未知" {
  const protocols = [summary.protocols?.v2, summary.protocols?.v3]
    .filter((protocol): protocol is OspfProtocolRuntime => !!protocol && protocol.state !== "not_configured");
  if (!protocols.length || protocols.some(protocol => !protocol.areasAvailable)) return "未知";
  return new Set(protocols.flatMap(protocol => protocol.areas.map(area => area.area))).size;
}

export function runtimeStateClass(state: string): "up" | "warn" | "" {
  const normalized = state.trim().toLowerCase();
  if (normalized.startsWith("full") || normalized === "established" || normalized === "up") return "up";
  if (normalized === "idle" || normalized === "down" || normalized === "init" || normalized === "loading") return "warn";
  return "";
}
