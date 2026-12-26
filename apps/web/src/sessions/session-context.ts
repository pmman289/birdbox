import type { DashboardResponse, SessionEditorContext } from "@birdbox/contracts/api";
import type { BgpSession, Peer } from "@birdbox/contracts/inventory";
import { isEbgpDashboardPeer } from "../dashboard/peer-kind";

/** Keep the reviewed endpoint independent of the runtime protocol status.
 * A new session has no session object yet, but still has a remote endpoint. */
export interface SessionSource {
  inventoryRevision: number | null;
  peer: Peer;
  session: BgpSession | null;
}

export function sessionSource(dashboard: DashboardResponse | null): SessionSource | null {
  const selected = dashboard?.selectedPeer;
  if (!dashboard?.node || !isEbgpDashboardPeer(selected) || selected.nodeId !== dashboard.node.id) return null;
  const { id, nodeId, name, address, asn, port, session } = selected;
  return { inventoryRevision: dashboard.inventoryRevision, peer: { id, nodeId, name, address, asn, port }, session };
}

export function sameEndpoint(a: Peer, b: Peer): boolean {
  return a.id === b.id && a.nodeId === b.nodeId && a.name === b.name
    && a.address === b.address && a.asn === b.asn && a.port === b.port
    && !a.managedBy && !b.managedBy;
}

export function sameSession(a: SessionSource, b: SessionSource): boolean {
  return sameEndpoint(a.peer, b.peer) && JSON.stringify(a.session) === JSON.stringify(b.session);
}

/** A revision covers the node, filters and other dependencies as well as the
 * session. A newer context can never authorize an older dashboard snapshot. */
export function matchesEditorContext(source: SessionSource, context: SessionEditorContext): boolean {
  if (source.inventoryRevision === null || !Number.isSafeInteger(source.inventoryRevision)
    || source.inventoryRevision < 1 || source.inventoryRevision !== context.inventoryRevision) return false;
  if (context.peer !== undefined && (!context.peer || !sameEndpoint(source.peer, context.peer))) return false;
  if (context.session && (context.session.nodeId !== source.peer.nodeId || context.session.peerId !== source.peer.id)) return false;
  return JSON.stringify(source.session) === JSON.stringify(context.session);
}

export function peerDescription(peer: Peer): string {
  const host = peer.address.includes(":") ? "[" + peer.address + "]" : peer.address;
  return host + ":" + peer.port + " · AS" + peer.asn;
}
