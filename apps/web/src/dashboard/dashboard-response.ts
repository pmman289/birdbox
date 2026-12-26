import type { DashboardResponse, DashboardRuntimeResponse, NodeHealthResponse } from "@birdbox/contracts/api";

const resources = [
  "defines", "functions", "filters", "rpki", "staticProtocols", "directProtocols", "kernelProtocols",
  "pipeProtocols", "sourcePolicies",
] as const;

function records(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => item && typeof item === "object" && !Array.isArray(item));
}

function revision(value: number | null): boolean {
  return value === null || (Number.isSafeInteger(value) && value > 0);
}

function runtimeValid(runtime: DashboardResponse["runtime"]): boolean {
  return !!runtime && typeof runtime.reachable === "boolean" && typeof runtime.bird2 === "boolean" && records(runtime.protocols);
}

/** Never publish a truncated gateway response as an empty controller.
 * Old read-only snapshots predate the selected revision and protocol lists. */
export function checkedDashboard(data: DashboardResponse): DashboardResponse {
  const inventory = data?.inventory;
  if (!inventory || !Number.isInteger(inventory.version)) throw new Error("控制器未返回有效的库存信息");
  if (inventory.version < 31) {
    for (const key of ["directProtocols", "kernelProtocols", "pipeProtocols"] as const) {
      if (inventory[key] === undefined) inventory[key] = [];
      if (data[key] === undefined) data[key] = [];
    }
    if (data.inventoryRevision === undefined) data.inventoryRevision = null;
  }
  if (!revision(data.inventoryRevision) || !records(inventory.nodes) || !records(inventory.peers)
    || !records(inventory.sessions) || !records(inventory.ospfDomains) || !records(inventory.ibgpDomains)
    || !resources.every(key => records(inventory[key]) && records(data[key]))
    || !records(data.cidrDefines?.ipv4) || !records(data.cidrDefines?.ipv6)
    || !records(data.peers) || !records(data.events) || typeof data.config !== "string" || !runtimeValid(data.runtime)) {
    throw new Error("控制器的库存或运行信息不完整，请刷新重试");
  }
  const { health, selection, node, selectedPeer } = data;
  if (!health || !["ready", "warning", "error"].includes(health.status)
    || ![health.totalNodes, health.onlineNodes, health.activeSessions, health.normalSessions, health.abnormalSessions]
      .every(count => Number.isSafeInteger(count) && count >= 0)
    || (health.nodeStatuses !== undefined && !records(health.nodeStatuses))) {
    throw new Error("控制器的健康信息不完整，请刷新重试");
  }
  if (!selection || (node !== null && !node?.id) || (selectedPeer !== null && !selectedPeer?.id)
    || selection.nodeId !== (node?.id ?? null) || selection.peerId !== (selectedPeer?.id ?? null)
    || data.runtime.nodeId !== selection.nodeId) {
    throw new Error("控制器返回的节点、对端与运行状态不匹配，请刷新重试");
  }
  return data;
}

export function checkNodeHealth(data: NodeHealthResponse): void {
  if (!data || !revision(data.inventoryRevision) || !records(data.nodeStatuses)) {
    throw new Error("控制器的节点健康信息不完整");
  }
}

export function checkRuntime(data: DashboardRuntimeResponse, nodeId: string): void {
  if (!data || (data.inventoryRevision !== undefined && !revision(data.inventoryRevision))
    || data.nodeId !== nodeId || !runtimeValid(data.runtime) || data.runtime.nodeId !== nodeId
    || !records(data.sessions) || !records(data.events) || typeof data.config !== "string") {
    throw new Error("控制器的会话运行信息不完整");
  }
}
