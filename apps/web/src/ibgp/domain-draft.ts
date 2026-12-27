import type { BgpSession, IbgpDomain, IbgpMember, ManagedNode } from "@birdbox/contracts/inventory";

/** All managed routers can be selected. A router ID alone is not an IGP endpoint. */
export function canvasMembers(nodes: readonly ManagedNode[], saved: readonly IbgpMember[] = []): IbgpMember[] {
  const present = new Set(saved.map(member => member.nodeId));
  const members = saved.map(member => ({ ...member }));
  for (const node of nodes) {
    if (!present.has(node.id)) members.push({ nodeId: node.id, address: node.igpAddress ?? "" });
  }
  return members;
}

export function memberLayout(layout: IbgpDomain["layout"], members: readonly IbgpMember[]): IbgpDomain["layout"] {
  const ids = new Set(members.map(member => member.nodeId));
  return Object.fromEntries(Object.entries(layout).filter(([id]) => ids.has(id)));
}

/** Keep previously configured isolated members. An unused card on the canvas
 * should not make a new node a routing dependency, or require it to have an IP. */
export function configuredDomain(
  draft: IbgpDomain, stored?: IbgpDomain, removed?: ReadonlySet<string>,
): IbgpDomain {
  const ids = new Set(stored?.members.map(member => member.nodeId).filter(id => !removed?.has(id)));
  for (const edge of draft.adjacencies) {
    ids.add(edge.leftNodeId);
    ids.add(edge.rightNodeId);
  }
  const members = draft.members.filter(member => ids.has(member.nodeId));
  return { ...draft, members, layout: memberLayout(draft.layout, members) };
}

/** A disconnected saved member remains configured until explicitly removed.
 * Include pending removals so they can be reversed even without an edge. */
export function isolatedMembers(draft: IbgpDomain, stored?: IbgpDomain): IbgpMember[] {
  if (!stored) return [];
  const linked = new Set(draft.adjacencies.flatMap(edge => [edge.leftNodeId, edge.rightNodeId]));
  return stored.members.filter(member => !linked.has(member.nodeId));
}

/** Removed connections retain their unsaved endpoint edits for undo, but
 * neither the preview signature nor its payload may include those sessions. */
export function configuredSessions(domain: IbgpDomain, edits: Record<string, BgpSession>): BgpSession[] {
  return domain.adjacencies.flatMap(edge => [edge.leftSessionId, edge.rightSessionId])
    .map(id => edits[id]).filter((session): session is BgpSession => !!session);
}

/** Compare what is actually submitted. Selection, layout and disconnected
 * candidates are independent of configuration. Preserve policy step order. */
export function ibgpFormKey(domain: IbgpDomain, sessions: BgpSession[]) {
  const { layout: _layout, ...settings } = domain;
  return JSON.stringify([settings, sessions], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

/** Sessions using this member's address follow an explicit endpoint edit.
 * Preserve independent source overrides held by legacy sessions. */
export function setMemberAddress(
  member: IbgpMember, sessions: Record<string, BgpSession>, address: string,
): void {
  const previous = member.address;
  member.address = address;
  for (const session of Object.values(sessions)) {
    if (session.nodeId === member.nodeId && session.localAddress === previous) session.localAddress = address;
  }
}
