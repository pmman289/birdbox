import type { Inventory } from "@birdbox/contracts/inventory";
import type { ResourceWorkspaceTarget } from "../shared/events";
import type { IconName } from "../shared/UiIcon.vue";
import { resourceTabs } from "../resources/resource-tabs";

export const workspaces = [
  { id: "sessionWorkspace", label: "eBGP 管理", icon: "globe" },
  { id: "ibgpWorkspace", label: "iBGP 管理", icon: "network" },
  { id: "ospfWorkspace", label: "OSPF 管理", icon: "topology" },
  { id: "resourceWorkspace", label: "资源管理", icon: "inventory" },
  { id: "auditWorkspace", label: "操作审计", icon: "shield" },
] as const;

export type Workspace = typeof workspaces[number]["id"];

export type Destination =
  | { kind: "workspace"; id: Workspace }
  | { kind: "resource"; id: ResourceWorkspaceTarget }
  | { kind: "session"; nodeId: string; peerId: string | null };

export interface JumpItem {
  icon: IconName;
  title: string;
  hint: string;
  search: string;
  target: Destination;
}

const shortcuts: JumpItem[] = [
  ...workspaces.map(({ id, label, icon }) => ({
    icon, title: label, hint: "工作区", search: id === "sessionWorkspace" ? "会话 peer" : id === "auditWorkspace" ? "日志 记录 audit" : "",
    target: { kind: "workspace" as const, id },
  })),
  ...resourceTabs.map(({ id, label, title, icon }) => ({
    icon, title: label, hint: "资源管理", search: id + " " + title,
    target: { kind: "resource" as const, id },
  })),
];

// Only use fields already visible in the console. Do not index credentials or configurations.
export function jumpItems(inventory?: Inventory): JumpItem[] {
  if (!inventory) return shortcuts;
  const items = [...shortcuts];
  const nodes = new Map(inventory.nodes.map(node => [node.id, node]));
  for (const node of nodes.values()) {
    items.push({
      icon: "server", title: node.name, hint: "节点 · " + node.routerId, search: node.id,
      target: { kind: "session", nodeId: node.id, peerId: null },
    });
  }
  const sessions = new Map(inventory.sessions.map(session => [session.peerId, session]));
  for (const peer of inventory.peers) {
    const session = sessions.get(peer.id);
    const node = nodes.get(peer.nodeId);
    if (!node || peer.managedBy?.kind === "ibgp-domain" || session?.sessionType === "ibgp") continue;
    items.push({
      icon: "globe", title: peer.name, hint: node.name + " · " + peer.address + " · AS" + peer.asn,
      search: "eBGP peer " + (session?.protocolName ?? ""),
      target: { kind: "session", nodeId: node.id, peerId: peer.id },
    });
  }
  return items;
}

export function findDestinations(items: JumpItem[], query: string): JumpItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/);
  if (!terms[0]) return items;
  return items.filter(item => {
    const text = [item.title, item.hint, item.search].join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  });
}
