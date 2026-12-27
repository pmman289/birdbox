import type { Inventory } from "@birdbox/contracts/inventory";
import type { ResourceWorkspaceTarget } from "../shared/events";
import type { IconName } from "../shared/UiIcon.vue";
import { resourceCatalog } from "../shared/resource-catalog";
import { isStaticPrefix } from "../shared/resource-list";
import { resourceTabs } from "../resources/resource-tabs";

export const workspaces = [
  { id: "sessionWorkspace", label: "eBGP 管理", icon: "globe" },
  { id: "ibgpWorkspace", label: "iBGP 管理", icon: "network" },
  { id: "ospfWorkspace", label: "OSPF 管理", icon: "topology" },
  { id: "resourceWorkspace", label: "资源管理", icon: "inventory" },
  { id: "birdWorkspace", label: "BIRD 运维", icon: "activity" },
  { id: "auditWorkspace", label: "操作审计", icon: "shield" },
] as const;

export type Workspace = typeof workspaces[number]["id"];

export type Destination =
  | { kind: "workspace"; id: Workspace }
  | { kind: "resource"; id: ResourceWorkspaceTarget; resourceId?: string; keyword?: string }
  | { kind: "route"; address: string }
  | { kind: "session"; nodeId: string; peerId: string | null };

export interface JumpItem {
  icon: IconName;
  title: string;
  hint: string;
  search: string;
  target: Destination;
  inheritedPrefixes?: string;
}

const shortcuts: JumpItem[] = [
  ...[...workspaces].sort((a, b) => Number(a.id === "birdWorkspace") - Number(b.id === "birdWorkspace")).map(({ id, label, icon }) => ({
    icon, title: label, hint: "工作区", search: id === "sessionWorkspace" ? "会话 peer" : id === "auditWorkspace" ? "日志 记录 audit" : id === "birdWorkspace" ? "birdc 节点 协议 路由 查询 日志 服务 巡检 配置 历史 BFD" : "",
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
  const catalog = resourceCatalog(inventory);
  const defines = new Map(catalog.defines.map(item => [item.id, item]));
  const inherited = new Map<string, string>();
  for (const tab of resourceTabs) {
    if (tab.id === "nodes" || tab.id === "peers") continue;
    for (const resource of catalog[tab.id]) {
      const name = "name" in resource ? resource.name : "";
      const title = resource.label || name || resource.id;
      const location = "nodeId" in resource ? nodes.get(resource.nodeId)?.name : undefined;
      const item: JumpItem = {
        icon: tab.icon, title, hint: [tab.label, location, name !== title && name].filter(Boolean).join(" · "),
        search: resource.id,
        target: { kind: "resource", id: tab.id, resourceId: resource.id },
      };
      // Avoid indexing raw source or copying a large Define into each consumer.
      if ("routes" in resource) {
        item.search += " " + (resource.routes ?? []).map(route => route.prefix).join(" ");
        const source = resource.defineId && defines.get(resource.defineId);
        if (source && source.type !== "expression") {
          if (!inherited.has(source.id)) inherited.set(source.id, source.entries.filter(isStaticPrefix).join(" ").toLowerCase());
          item.inheritedPrefixes = inherited.get(source.id);
        }
      }
      items.push(item);
    }
  }
  return items;
}

export function findDestinations(items: JumpItem[], query: string): JumpItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/);
  if (!terms[0]) return items;
  return items.filter(item => {
    const text = [item.title, item.hint, item.search].join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term) || item.inheritedPrefixes?.includes(term));
  });
}
