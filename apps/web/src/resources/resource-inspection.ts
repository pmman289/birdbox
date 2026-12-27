import type { DefineReference } from "@birdbox/contracts/define-references";
import type { Inventory, StaticRouteAction } from "@birdbox/contracts/inventory";
import type { ResourceWorkspaceTarget } from "../shared/events";
import { isStaticPrefix } from "../shared/resource-list";
import { resourceCatalog } from "../shared/resource-catalog";
import { policyText } from "../sessions/session-changes";
import { resourceTabs } from "./resource-tabs";

export type ResourceTarget = {
  kind: ResourceWorkspaceTarget | "sessions" | "ospf";
  id: string;
  keyword?: string;
  locations?: DefineReference["locations"];
  via?: string[];
  label?: string;
};
export type UseLocation = NonNullable<DefineReference["locations"]>[number];

export interface FollowReference {
  origin: string;
  reference: DefineReference;
  location?: UseLocation;
  resume: () => void;
}

export function locationText(part: UseLocation, names: ReadonlyMap<string, string>) {
  const action = { import: "导入", export: "导出", routes: "静态路由", raw: "自定义配置", internal: "内部路由" };
  return [part.nodeId && (names.get(part.nodeId) ?? part.nodeId),
    part.family === "ipv4" ? "IPv4" : part.family === "ipv6" ? "IPv6" : "", action[part.direction]]
    .filter(Boolean).join(" · ");
}

function forwarding(value: StaticRouteAction | null) {
  if (!value) return "未设置动作";
  if (typeof value === "string") return value;
  const next = value.recursiveVia || value.nextHops.map(hop => [hop.address, hop.interface].filter(Boolean).join(" ")).join(", ");
  return [value.enabled === false && "已停用", value.type, next].filter(Boolean).join(" ");
}

// A read-only summary must never render an arbitrary inventory object, raw
// policy code, credentials, or private transport settings.
export function inspectResource(inventory: Inventory, target: ResourceTarget) {
  const { kind, id } = target;
  const nodeNames = new Map(inventory.nodes.map(node => [node.id, node.name]));
  const groups = resourceCatalog(inventory);
  const rows: { label: string; value: string }[] = [];
  function row(label: string, value: string | number | null | undefined) {
    if (value != null && value !== "") rows.push({ label, value: String(value) });
  }
  const find = <T extends { id: string }>(list: readonly T[] = []) => list.find(item => item.id === id);
  const item = kind === "sessions" ? find(inventory.sessions) : kind === "ospf" ? find(inventory.ospfDomains)
    : groups[kind].find(item => item.id === id);
  if (!item) return null;
  const label = "label" in item && item.label || ("name" in item && item.name) || ("protocolName" in item && item.protocolName) || id;
  const category = kind === "sessions" ? "BGP 会话" : kind === "ospf" ? "OSPF" : resourceTabs.find(tab => tab.id === kind)?.label;
  if ("name" in item && label !== item.name) row("BIRD 名称", item.name);
  if ("nodeId" in item) row("所属节点", nodeNames.get(item.nodeId) ?? item.nodeId);
  if ("nodeIds" in item) row("可用范围", item.nodeIds?.map(key => nodeNames.get(key) ?? key).join("、") ?? "所有节点");
  if ("enabled" in item) row("状态", item.enabled ? "已启用" : "已停用");
  if ("family" in item) row("地址族", item.family === "ipv6" ? "IPv6" : "IPv4");
  if ("ipv4" in item) row("地址族", [item.ipv4 && "IPv4", item.ipv6 && "IPv6"].filter(Boolean).join(" / "));
  switch (kind) {
    case "sessions": {
      const session = find(inventory.sessions)!;
      const peer = inventory.peers.find(peer => peer.id === session.peerId);
      row("远端", peer && `${peer.name} · ${peer.address} · AS${peer.asn}`);
      row("本地", `${session.localAddress || "自动选择"} · AS${session.localAsn} · 端口 ${session.localPort}`);
      for (const family of ["ipv4", "ipv6"] as const) {
        const channel = session.channels[family];
        if (!channel) continue;
        const channelName = (family === "ipv4" ? "IPv4" : "IPv6") + (channel.enabled ? "" : "（停用）");
        row(channelName + " 导入", policyText(channel.importPolicy, "import", null, inventory));
        row(channelName + " 导出", policyText(channel.exportPolicy, "export", channel.exportDefineId, inventory));
      }
      break;
    }
    case "ospf": {
      const domain = find(inventory.ospfDomains)!;
      row("域内节点", domain.nodeConfigs.map(config => nodeNames.get(config.nodeId) ?? config.nodeId).join("、"));
      for (const part of target.locations ?? []) {
        const endpoint = domain.nodeConfigs.find(config => config.nodeId === part.nodeId);
        if (!endpoint || !part.family || (part.direction !== "import" && part.direction !== "export")) continue;
        const version = part.family === "ipv4" ? "ospfv2" : "ospfv3";
        const policy = (part.direction === "import" ? endpoint.importPolicies : endpoint.exportPolicies)[version];
        row(locationText(part, nodeNames), policyText(policy, part.direction, endpoint.exportDefineIds[version], inventory));
      }
      break;
    }
    case "statics": {
      const protocol = find(groups.statics)!;
      row("路由表", protocol.table?.name ?? (protocol.family === "ipv4" ? "master4" : "master6"));
      const source = groups.defines.find(define => define.id === protocol.defineId);
      const prefix = target.keyword?.trim().toLowerCase();
      const matches = (value: string) => !prefix || value.toLowerCase().includes(prefix);
      const routes = protocol.routes ?? [];
      const manual = routes.filter(route => matches(route.prefix));
      const inherited = source && source.type !== "expression" ? source.entries.filter(entry => isStaticPrefix(entry) && matches(entry)) : [];
      row("路由来源", [source && "Define · " + source.name, routes.length && "手工 " + routes.length + " 条"].filter(Boolean).join(" / ") || "自定义配置");
      if (manual.length || inherited.length) {
        row(prefix ? "匹配路由" : "标准路由", (manual.length + inherited.length) + " 条" + (manual.length + inherited.length > 20 ? " · 仅显示前 20 条" : ""));
        for (const route of manual.slice(0, 20)) row(route.prefix, forwarding(route));
        for (const entry of inherited.slice(0, Math.max(0, 20 - manual.length))) row(entry, forwarding(protocol.routeActions?.[entry] ?? protocol.action));
      }
      break;
    }
    case "defines": {
      const define = find(groups.defines)!;
      row("类型", define.type === "expression" ? "表达式" : define.type === "cidr4" ? "IPv4 CIDR" : "IPv6 CIDR");
      if (define.type !== "expression") {
        row("来源", define.entrySource.kind === "manual" ? "手工输入" : define.entrySource.asSet);
        row("前缀", define.entries.length + " 条" + (define.entries.length > 20 ? " · 仅显示前 20 条" : ""));
        row("条目", define.entries.slice(0, 20).join("\n"));
      }
      break;
    }
    case "nodes": {
      const node = find(groups.nodes)!;
      row("Router ID", node.routerId);
      row("管理方式", node.transport);
      row("监听端口", node.listenPort);
      break;
    }
    case "peers": {
      const peer = find(groups.peers)!;
      row("邻居地址", peer.address);
      row("远端 ASN", peer.asn);
      row("端口", peer.port);
      break;
    }
    case "directs": row("接口", find(groups.directs)!.interfaces.join("、")); break;
    case "kernels": row("内核表", find(groups.kernels)!.table ?? "系统默认"); break;
    case "pipes": {
      const pipe = find(groups.pipes)!;
      row("路由表", pipe.table.name + " ↔ " + pipe.peerTable.name);
      row("导入", policyText(pipe.importPolicy, "import", null, inventory));
      row("导出", policyText(pipe.exportPolicy, "export", null, inventory));
      break;
    }
    case "rpki": {
      const rpki = find(groups.rpki)!;
      row("来源", rpki.sourceType === "file" ? "本地文件" : "RPKI-RTR · " + rpki.remote);
      row("ROA 表", [rpki.roa4Table, rpki.roa6Table].filter(Boolean).join(" / "));
      break;
    }
    case "sourcePolicies": {
      const policy = find(groups.sourcePolicies)!;
      row("出口组", policy.groups.length);
      row("内部前缀", policy.internalDefineIds.map(key => groups.defines.find(item => item.id === key)?.name ?? key).join("、"));
      break;
    }
    case "filters": case "functions": {
      const policy = find(groups[kind])!;
      row("策略源码", policy.source.split("\n").length + " 行 · 进入编辑查看全文");
      break;
    }
  }
  return { label, category, rows, nodeNames };
}
