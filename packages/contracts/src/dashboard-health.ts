import type { DashboardPeer, InventoryHealth, NodeHealthSummary, NodeRuntime, ProtocolRuntime } from "./api.js";
import type { BgpSession, ManagedNode, Peer } from "./inventory.js";

function missingProtocol(name: string): ProtocolRuntime {
  return {
    name, configured: false, disabled: false, state: null, established: false,
    neighbor: null, neighborAs: null, imported: null, exported: null,
  };
}

function nodeOnline(runtime: Pick<NodeRuntime, "reachable" | "bird2"> | undefined): boolean {
  return runtime?.reachable === true && runtime.bird2 === true;
}

function sessionEstablished(session: BgpSession, protocol?: ProtocolRuntime): boolean {
  return session.enabled !== false && protocol?.configured !== false && protocol?.established === true && !protocol.disabled;
}

export function dashboardPeers(
  peers: Peer[], sessions: BgpSession[], runtime: NodeRuntime, selectedId: string | null,
): { peers: DashboardPeer[]; selectedPeer: DashboardPeer | null; established: boolean } {
  const protocols = new Map(runtime.protocols.map(protocol => [protocol.name, protocol]));
  const byPeer = new Map(sessions.map(session => [session.peerId, session]));
  const items = peers.map(peer => {
    const session = byPeer.get(peer.id) ?? null;
    const protocol = session ? protocols.get(session.protocolName) ?? missingProtocol(session.protocolName) : null;
    return { ...peer, session, protocol };
  });
  const selectedPeer = items.find(peer => peer.id === selectedId) ?? null;
  const established = Boolean(nodeOnline(runtime) && selectedPeer?.session
    && sessionEstablished(selectedPeer.session, selectedPeer.protocol ?? undefined));
  return { peers: items, selectedPeer, established };
}

/** Sessions passed here belong to this node and include both iBGP and eBGP. */
export function summarizeNodeHealth(
  node: Pick<ManagedNode, "id" | "name">, sessions: BgpSession[], runtime?: NodeRuntime,
): NodeHealthSummary {
  const online = nodeOnline(runtime);
  const protocols = new Map(runtime?.protocols.map(protocol => [protocol.name, protocol]));
  let activeSessions = 0;
  let normalSessions = 0;
  const abnormalSessionIds: string[] = [];
  for (const session of sessions) {
    if (session.enabled === false) continue;
    activeSessions++;
    if (online && sessionEstablished(session, protocols.get(session.protocolName))) normalSessions++;
    else if (online) abnormalSessionIds.push(session.id);
  }
  return {
    nodeId: node.id,
    name: node.name,
    status: !online ? "error" : normalSessions < activeSessions ? "warning" : "ready",
    reachable: runtime?.reachable === true,
    bird2: runtime?.bird2 === true,
    version: runtime?.version ?? null,
    error: runtime?.error ?? (online ? null : "节点不可达或 BIRD 未运行"),
    activeSessions, normalSessions, ...(online ? { abnormalSessionIds } : {}),
  };
}

function healthTotals(totalNodes: number, onlineNodes: number, activeSessions: number, normalSessions: number): InventoryHealth {
  const abnormalSessions = activeSessions - normalSessions;
  return {
    status: onlineNodes < totalNodes ? "error" : abnormalSessions > 0 ? "warning" : "ready",
    totalNodes, onlineNodes, activeSessions, normalSessions, abnormalSessions,
  };
}

export function aggregateHealth(nodeStatuses: NodeHealthSummary[]): InventoryHealth {
  let onlineNodes = 0;
  let activeSessions = 0;
  let normalSessions = 0;
  for (const node of nodeStatuses) {
    if (nodeOnline(node)) onlineNodes++;
    activeSessions += node.activeSessions;
    normalSessions += node.normalSessions;
  }
  return { ...healthTotals(nodeStatuses.length, onlineNodes, activeSessions, normalSessions), nodeStatuses };
}

/** Older controllers return totals without per-node status. Only then do we need a delta. */
export function replaceNodeHealth(
  health: InventoryHealth, next: NodeHealthSummary, previous: () => NodeHealthSummary,
): InventoryHealth {
  const statuses = health.nodeStatuses?.map(node => node.nodeId === next.nodeId ? next : node);
  if (statuses?.length === health.totalNodes && statuses.includes(next)) return aggregateHealth(statuses);
  const old = previous();
  const online = health.onlineNodes - Number(nodeOnline(old)) + Number(nodeOnline(next));
  const active = Math.max(0, health.activeSessions - old.activeSessions + next.activeSessions);
  const normal = health.normalSessions - old.normalSessions + next.normalSessions;
  return {
    ...healthTotals(health.totalNodes, Math.min(health.totalNodes, Math.max(0, online)), active, Math.min(active, Math.max(0, normal))),
    nodeStatuses: statuses,
  };
}
