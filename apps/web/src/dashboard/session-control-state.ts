import type { DashboardResponse, DashboardRuntimeResponse, NodeRuntime, SessionApplyResponse } from "@birdbox/contracts/api";
import type { BgpSession } from "@birdbox/contracts/inventory";
import { dashboardPeers, replaceNodeHealth, summarizeNodeHealth } from "../../../../packages/contracts/src/dashboard-health.js";

function withNodeState(current: DashboardResponse, runtime: NodeRuntime, sessions: BgpSession[]): DashboardResponse {
  const node = current.node;
  if (!node || runtime.nodeId !== node.id) return current;
  const health = replaceNodeHealth(current.health, summarizeNodeHealth(node, sessions, runtime), () =>
    summarizeNodeHealth(node, current.inventory.sessions.filter(item => item.nodeId === node.id), current.runtime));
  return {
    ...current,
    ...dashboardPeers(current.peers, sessions, runtime, current.selectedPeer?.id ?? null),
    runtime,
    health,
  };
}

export function runtimeDashboardSnapshot(current: DashboardResponse, response: DashboardRuntimeResponse): DashboardResponse {
  if (current.node?.id !== response.nodeId || response.runtime.nodeId !== response.nodeId) return current;
  const sessions = response.sessions.filter(session => session.nodeId === response.nodeId);
  return {
    ...withNodeState(current, response.runtime, sessions),
    inventory: {
      ...current.inventory,
      sessions: [...current.inventory.sessions.filter(session => session.nodeId !== response.nodeId), ...sessions],
    },
    config: response.config,
    events: response.events,
  };
}

export function editorSessionSnapshot(
  current: DashboardResponse, peerId: string, session: BgpSession | null, applied?: SessionApplyResponse,
): DashboardResponse {
  const nodeId = current.node?.id;
  if (!nodeId || current.selectedPeer?.id !== peerId || (session && (session.nodeId !== nodeId || session.peerId !== peerId))) {
    return current;
  }
  const oldName = current.selectedPeer.session?.protocolName;
  const sessions = current.inventory.sessions.filter(item => item.nodeId === nodeId && item.peerId !== peerId);
  if (session) sessions.push(session);
  let runtime = current.runtime;
  if (applied && session) {
    // Until the next inspection, the replaced protocol can no longer be counted as established.
    const protocols = runtime.protocols.filter(item => item.name !== oldName && item.name !== session.protocolName);
    if (session.enabled) {
      protocols.push({
        name: session.protocolName, configured: true, disabled: false,
        state: applied.established ? "Established" : "Starting", established: applied.established,
        neighbor: current.selectedPeer.address, neighborAs: current.selectedPeer.asn, imported: null, exported: null,
      });
    }
    runtime = { ...runtime, protocols };
  }
  return runtimeDashboardSnapshot({ ...current, inventoryRevision: applied?.inventoryRevision ?? current.inventoryRevision }, {
    nodeId, sessions, runtime,
    config: applied?.config ?? current.config,
    events: applied?.events ?? current.events,
  });
}

export function sessionProtocolEnabledSnapshot(
  current: DashboardResponse, sessionId: string, enabled: boolean,
): DashboardResponse {
  const sessions = current.inventory.sessions.filter(item => item.nodeId === current.node?.id);
  const session = sessions.find(item => item.id === sessionId);
  if (!session) return current;
  const protocols = current.runtime.protocols.map(protocol => protocol.name === session.protocolName
    ? { ...protocol, disabled: !enabled, established: false, state: enabled ? "Starting" : "Idle" }
    : protocol);
  return withNodeState(current, { ...current.runtime, protocols }, sessions);
}
