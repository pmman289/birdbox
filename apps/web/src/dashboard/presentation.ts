import type { AddressFamily } from "@birdbox/contracts/inventory";
import type { DashboardPeer, DashboardResponse } from "@birdbox/contracts/api";

export interface ProtocolPresentation {
  label: string;
  className: "unconfigured" | "disabled" | "down" | "established" | "unknown";
}

export function protocolPresentation(dashboard: DashboardResponse | null, peer: DashboardPeer): ProtocolPresentation {
  if (!peer.session) return { label: "未配置", className: "unconfigured" };
  if (peer.session.enabled === false) return { label: "已停用", className: "disabled" };
  if (peer.protocol?.disabled) return { label: "手动停止", className: "disabled" };
  if (!dashboard?.runtime.reachable) return { label: "节点不可达", className: "down" };
  if (dashboard.runtime.bird2 === false) return { label: "BIRD 不可用", className: "down" };
  if (peer.protocol?.established) return { label: "Established", className: "established" };
  if (peer.protocol?.state) return { label: peer.protocol.state, className: "down" };
  if (peer.protocol?.configured === false) return { label: "未加载", className: "unknown" };
  return { label: "等待运行", className: "unknown" };
}

export function enabledFamilies(peer: DashboardPeer): AddressFamily[] {
  return (["ipv4", "ipv6"] as const).filter((family) => peer.session?.channels[family]?.enabled);
}

export function familyLabel(family: AddressFamily): string {
  return family === "ipv4" ? "IPv4" : "IPv6";
}

export function routeCount(peer: DashboardPeer, family: AddressFamily, direction: "imported" | "exported"): number | null {
  const families = enabledFamilies(peer);
  if (!families.includes(family)) return null;
  const channel = peer.protocol?.channels?.[family];
  const fallback = families.length === 1 ? peer.protocol : null;
  return channel?.[direction] ?? fallback?.[direction] ?? null;
}

export function routesAvailable(peer: DashboardPeer, dashboard: DashboardResponse | null): boolean {
  return Boolean(
    peer.session?.enabled !== false
      && enabledFamilies(peer).length
      && dashboard?.runtime.reachable
      && dashboard.runtime.bird2 !== false
      && peer.protocol?.configured !== false,
  );
}
