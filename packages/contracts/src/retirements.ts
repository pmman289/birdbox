import { auditId } from "./audit.js";
import type { ManagedNode } from "./inventory.js";

export interface Retirement {
  requestId: string;
  nodeId: string;
  transport: ManagedNode["transport"];
  deploymentMode: ManagedNode["deploymentMode"];
  managedConfig: "cleared" | "manual";
  openWrt: boolean;
  recordedAt: string;
  checkedAt: string | null;
}

export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

export function isRetirement(value: unknown): value is Retirement {
  if (!value || typeof value !== "object") return false;
  const row = value as Retirement;
  const time = (field: unknown) => typeof field === "string" && Number.isFinite(Date.parse(field))
    && new Date(field).toISOString() === field;
  return validRequestId(row.requestId) && auditId(row.nodeId)
    && ["local", "ssh", "agent"].includes(row.transport) && ["legacy", "include"].includes(row.deploymentMode)
    && ["cleared", "manual"].includes(row.managedConfig) && typeof row.openWrt === "boolean"
    && time(row.recordedAt) && (row.checkedAt === null || time(row.checkedAt));
}

/** This checklist is also the text export. Never include a hostname, file
 * contents, install URLs, credentials or the original node payload. */
export function retirementSteps(entry: Retirement): string[] {
  return [
    "核对原设备身份与退役时间。如节点 ID 已复用，请勿更改新设备。",
    ...(entry.managedConfig === "manual" ? ["强制删除未清空配置，人工核对受管配置、邻接与关联节点。"] : []),
    ...(entry.transport === "agent" ? ["停用原 birdbox-agent 服务，清理环境文件及注册凭据。"] : []),
    ...(entry.transport === "ssh" ? ["从 authorized_keys 移除仅供本控制器使用的公钥。"] : []),
    ...(entry.openWrt ? ["若曾修改 OpenWrt 的 BIRD 启动项，请核对管理组参数。"] : []),
    ...(entry.deploymentMode === "include" ? ["核对并移除对应 include，执行配置检查，确认后重载并清理生成配置。"] : []),
    "核对 BIRD 当前配置、系统路由规则和开机服务，保留其他配置仍需的规则。",
  ];
}

export function retirementText(entry: Retirement) {
  return [
    "Birdbox 节点退役交接", "节点 ID " + entry.nodeId, "请求编号 " + entry.requestId,
    "记录时间 " + entry.recordedAt, "接入方式 " + entry.transport + " · " + entry.deploymentMode,
    entry.managedConfig === "cleared" ? "受管配置已清空" : "强制删除，受管配置须人工核对",
    entry.checkedAt ? "主机清理已人工核对 " + entry.checkedAt : "主机清理待人工核对",
    ...retirementSteps(entry).map((text, index) => `${index + 1}. ${text}`),
  ].join("\n") + "\n";
}
