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
export function configuredDomain(draft: IbgpDomain, stored?: IbgpDomain): IbgpDomain {
  const ids = new Set(stored?.members.map(member => member.nodeId));
  for (const edge of draft.adjacencies) {
    ids.add(edge.leftNodeId);
    ids.add(edge.rightNodeId);
  }
  const members = draft.members.filter(member => ids.has(member.nodeId));
  return { ...draft, members, layout: memberLayout(draft.layout, members) };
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
