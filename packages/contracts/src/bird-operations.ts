import type { ManagedNode } from "./inventory.js";

/** Fixed operation IDs cross the HTTP/RPC boundary. No shell or CLI text is submitted. */
export const birdQueries = {
  status: ["守护进程", "show status"],
  protocols: ["协议总览", "show protocols"],
  details: ["协议详情", "show protocols all"],
  interfaces: ["接口地址", "show interfaces"],
  links: ["接口摘要", "show interfaces summary"],
  memory: ["内存占用", "show memory"],
  symbols: ["符号目录", "show symbols"],
  routes: ["路由查询", "show route"],
  "roa-check": ["ROA 起源验证", "eval roa_check"],
  "aspa-check": ["ASPA 路径验证", "eval aspa_check"],
  static: ["静态路由", "show static"],
  bfd: ["BFD 会话", "show bfd sessions"],
  ospf: ["OSPF 区域", "show ospf"],
  "ospf-neighbors": ["OSPF 邻居", "show ospf neighbors"],
  "ospf-interface": ["OSPF 接口", "show ospf interface"],
  "ospf-state": ["OSPF 网络状态", "show ospf state"],
  "ospf-topology": ["OSPF 拓扑", "show ospf topology"],
  "ospf-lsadb": ["OSPF 链路状态库", "show ospf lsadb"],
  "rip-interfaces": ["RIP 接口", "show rip interfaces"],
  "rip-neighbors": ["RIP 邻居", "show rip neighbors"],
  "babel-interfaces": ["Babel 接口", "show babel interfaces"],
  "babel-neighbors": ["Babel 邻居", "show babel neighbors"],
  "babel-entries": ["Babel 前缀", "show babel entries"],
  "babel-routes": ["Babel 路由", "show babel routes"],
  mpls: ["MPLS 范围", "show mpls ranges"],
  "config-status": ["配置状态", "configure status"],
  "config-check": ["在线校验", "configure check"],
  "disk-check": ["离线语法检查", "bird -p"],
  "service-status": ["服务状态", "service status"],
  logs: ["服务日志", "service logs"],
} as const;

export const birdControls = {
  enable: ["启用协议", "enable", "恢复协议运行。邻居建立和路由收敛需要时间。"],
  disable: ["停用协议", "disable", "立即中断该实例并撤销相关路由。持久配置不会改变。"],
  restart: ["重启协议", "restart", "协议及邻接将中断，相关路由可能暂时撤销。"],
  reload: ["双向刷新", "reload", "重新处理导入和导出路由，可能触发大量更新。"],
  "reload-in": ["刷新导入", "reload in", "重新处理入站路由。对端或通道不支持刷新时会失败。"],
  "reload-out": ["刷新导出", "reload out", "重新评估出站策略并向邻居更新路由。"],
  debug: ["协议调试", "debug", "调试日志会增加 CPU 和磁盘负载，排障结束后请关闭。"],
  mrtdump: ["MRT 记录", "mrtdump", "仅使用设备上已配置的 MRT 目标。可能增加磁盘占用。"],
  configure: ["重载配置", "configure", "加载设备当前磁盘配置，可能重启协议。请先核对文件是否与库存一致。"],
  "configure-soft": ["软重载", "configure soft", "允许过滤器变化而不重启相关协议，既有路由可能仍使用旧策略。"],
  "configure-confirm": ["确认重载", "configure confirm", "取消 BIRD 的定时撤销。请先核验邻居及关键路由。"],
  "configure-undo": ["撤销重载", "configure undo", "撤销最近的运行配置。磁盘文件和库存不会随之恢复。"],
  down: ["关闭进程", "down", "直接请求当前 BIRD 进程退出，所有协议都将中断，管理通道可能失联。服务管理器可能自动拉起新进程。"],
  "graceful-restart": ["优雅关闭", "graceful restart", "BIRD 将为优雅重启而退出。必须另行启动或由服务管理器接管，邻居可能超时。"],
  "service-start": ["启动服务", "service start", "从磁盘配置启动系统 BIRD 服务。"],
  "service-stop": ["停止服务", "service stop", "所有协议都将中断。经该路由器连接的管理通道可能失联。"],
  "service-restart": ["重启服务", "service restart", "所有协议都将重建。经该路由器连接的管理通道可能失联。"],
  "service-enable": ["启用开机启动", "service enable", "修改系统开机启动设置，不改变当前进程。"],
  "service-disable": ["关闭开机启动", "service disable", "下次系统启动时 BIRD 将不会自动启动。"],
} as const;

export type BirdQuery = keyof typeof birdQueries;
export type BirdControl = keyof typeof birdControls;
export type BirdOperation = BirdQuery | BirdControl;
export type BirdOptions = Record<string, string>;

export const protocolControls = ["enable", "disable", "restart", "reload", "reload-in", "reload-out", "debug", "mrtdump"] as const;
export const configurationControls = ["configure", "configure-soft", "configure-confirm", "configure-undo"] as const;
export const shutdownControls = ["down", "graceful-restart"] as const;
export const serviceControls = ["service-start", "service-stop", "service-restart", "service-enable", "service-disable"] as const;
export const debugOptions = ["off", "states", "events", "routes", "filters", "interfaces", "packets", "all"] as const;
export const mrtOptions = ["off", "states", "messages", "all"] as const;
export const symbolKinds = ["table", "protocol", "filter", "function", "template"] as const;

export function isBirdControl(op: unknown): op is BirdControl {
  return typeof op === "string" && Object.hasOwn(birdControls, op);
}

export function isBirdQuery(op: unknown): op is BirdQuery {
  return typeof op === "string" && Object.hasOwn(birdQueries, op);
}

export function isProtocolControl(op: BirdOperation): boolean {
  return protocolControls.some(value => op === value);
}

export function isServiceOperation(op: BirdOperation): boolean {
  return op === "logs" || op.startsWith("service-");
}

/** Agent can pin custom instances locally. SSH can only resolve the standard service. */
export function supportsBirdService(node: ManagedNode): boolean {
  return node.deploymentMode === "include" && (node.transport === "agent"
    || (node.transport === "ssh" && ["/etc/bird/bird.conf", "/etc/bird.conf"].includes(node.mainConfigPath)
      && /^\/(?:var\/)?run\/(?:bird\/)?bird\.ctl$/.test(node.socketPath)));
}

export interface BirdProtocol {
  name: string;
  type: string;
  table: string;
  state: string;
  since: string;
  info: string;
  disabled: boolean;
  channels: { name: string; table: string; state: string; imported: number | null; exported: number | null; filtered: number | null }[];
}

export interface BirdQueryResult {
  nodeId: string;
  inventoryRevision: number;
  op: BirdQuery;
  command: string;
  output: string;
  checkedAt: string;
  truncated: boolean;
  empty: boolean;
  page?: number;
  protocols?: BirdProtocol[];
  symbols?: { name: string; kind: string }[];
}

export interface BirdControlPreview {
  nodeId: string;
  nodeName: string;
  inventoryRevision: number;
  valid: true;
  previewId: string;
  candidateHash: string;
  op: BirdControl;
  command: string;
  protocolName?: string;
  risk: string;
  before: string;
  checkedAt: string;
}

export interface BirdControlReceipt {
  nodeId: string;
  inventoryRevision: number;
  op: BirdControl;
  command: string;
  protocolName?: string;
  previewId: string;
  checkedAt: string;
  output: string;
  readback: string;
  outcome: "verified" | "accepted" | "unverified";
  message: string;
}

export const birdChannels = [
  "ipv4", "ipv6", "ipv4-mc", "ipv6-mc", "ipv4-mpls", "ipv6-mpls", "ipv6-sadr",
  "vpn4", "vpn6", "vpn4-mc", "vpn6-mc", "vpn4-mpls", "vpn6-mpls",
  "roa4", "roa6", "flow4", "flow6", "mpls", "aspa", "neighbors", "pri", "sec",
] as const;
export const routeViews = ["export", "exported", "preexport", "noexport"] as const;
export const routeMatches = ["for", "exact", "in"] as const;
export const routePredicates = ["as-path", "community", "large-community", "from", "preference"] as const;
export const routePageSize = 100;
export const routeMaxPage = 10001;

export function birdFields(op: BirdOperation): readonly string[] {
  switch (op) {
    case "routes": return [
      "table", "target", "match", "source", "view", "peer", "channel", "channelTable", "filter",
      "predicate", "word", "primary", "filtered", "verbose", "summary", "page",
    ];
    case "roa-check": return ["table", "target", "asn"];
    case "aspa-check": return ["table", "path", "direction"];
    case "symbols": return ["kind", "name"];
    case "mpls": return ["name"];
    case "bfd": return ["protocol", "interface", "address", "family", "scope", "verbose"];
    case "ospf-lsadb": return ["protocol", "scope", "area", "type", "lsid", "router"];
    case "ospf-state": case "ospf-topology": return ["protocol", "verbose"];
    case "ospf-interface": case "ospf-neighbors": case "rip-neighbors": case "rip-interfaces":
    case "babel-interfaces": case "babel-neighbors": return ["protocol", "interface"];
    case "debug": return ["protocol", "mask", "channel"];
    case "mrtdump": return ["protocol", "mask"];
    case "static": case "protocols": case "details": case "ospf": case "babel-entries": case "babel-routes":
    case "reload": case "reload-in": case "reload-out": return ["protocol"];
    case "enable": case "disable": case "restart": return ["protocol", "message"];
    case "configure": case "configure-soft": return ["timeout"];
    case "logs": return ["lines"];
    default: return [];
  }
}

export function safeBirdSymbol(text: string): boolean {
  return /^[a-zA-Z0-9_.:-]{1,64}$/.test(text) && !/^all$/i.test(text);
}

export function birdSymbol(text: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(text) ? text : "'" + text + "'";
}
