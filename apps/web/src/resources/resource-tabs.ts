import type { ResourceWorkspaceTarget } from "../shared/events";
import type { IconName } from "../shared/UiIcon.vue";

interface ResourceTab {
  icon: IconName;
  id: ResourceWorkspaceTarget;
  label: string;
  title: string;
  addLabel: string;
  columns: string[];
  tableClass?: string;
}

export const resourceTabs: ResourceTab[] = [
  { id: "nodes", icon: "server", label: "受管节点", title: "受管节点", addLabel: "添加节点", columns: ["节点", "管理方式", "Router ID", "监听端口", "连接状态", "操作"] },
  { id: "peers", icon: "globe", label: "eBGP 远端", title: "eBGP 远端", addLabel: "添加 Peer", columns: ["Peer", "所属节点", "邻居地址", "远端 ASN", "操作"] },
  { id: "defines", icon: "layers", label: "Defines", title: "Defines", addLabel: "添加 Define", columns: ["Define", "类型", "可用范围", "顺序", "值", "状态", "引用", "操作"], tableClass: "ordered-resource-table" },
  { id: "statics", icon: "routes", label: "Static", title: "Static Protocols", addLabel: "添加 Static", columns: ["Static", "所属节点", "地址族", "标准路由", "Import / Export", "状态", "操作"], tableClass: "protocol-resource-table" },
  { id: "directs", icon: "direct", label: "Direct", title: "Direct Protocols", addLabel: "添加 Direct", columns: ["Direct", "所属节点", "接口", "地址族", "状态", "操作"], tableClass: "protocol-resource-table" },
  { id: "pipes", icon: "transfer", label: "Pipe", title: "Pipe Protocols", addLabel: "添加 Pipe", columns: ["Pipe", "下发节点", "地址族", "路由表", "传递方向", "状态", "操作"], tableClass: "protocol-resource-table" },
  { id: "kernels", icon: "inventory", label: "Kernel", title: "Kernel Protocols", addLabel: "添加 Kernel", columns: ["Kernel", "下发节点", "地址族", "策略", "状态", "操作"], tableClass: "protocol-resource-table" },
  { id: "functions", icon: "policy", label: "Functions", title: "Functions", addLabel: "添加 Function", columns: ["显示名称 / Function", "可用范围", "顺序", "状态", "引用", "操作"], tableClass: "ordered-resource-table" },
  { id: "filters", icon: "filter", label: "Filters", title: "Filters", addLabel: "添加 Filter", columns: ["显示名称 / Filter", "可用范围", "状态", "引用", "操作"] },
  { id: "rpki", icon: "shield", label: "RPKI", title: "RPKI", addLabel: "添加 RPKI", columns: ["资源", "来源", "可用范围", "ROA Table", "状态", "操作"], tableClass: "protocol-resource-table" },
  { id: "sourcePolicies", icon: "network", label: "源地址出口", title: "源地址出口映射", addLabel: "新增映射集", columns: ["映射集", "下发节点", "出口组", "源 CIDR", "状态", "操作"], tableClass: "protocol-resource-table" },
];
