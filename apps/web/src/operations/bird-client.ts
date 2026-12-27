import { birdCommand } from "../../../../packages/contracts/src/bird-command.js";
import {
  birdControls, type BirdControl, type BirdControlPreview, type BirdControlReceipt,
  type BirdOptions, type BirdProtocol, type BirdQuery, type BirdQueryResult,
} from "../../../../packages/contracts/src/bird-operations.js";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import { api, ApiError } from "../shared/api-client";
import { object, positiveInteger, text } from "../shared/receipt-shapes";

export interface BirdTarget {
  node: ManagedNode;
  revision: number;
}

export interface ControlRequest {
  op: BirdControl;
  args: BirdOptions;
}

export function endpoint(nodeId: string) {
  return `/api/nodes/${encodeURIComponent(nodeId)}/bird`;
}

export function problem(cause: unknown, writing = false): string {
  const reason = cause instanceof Error ? cause.message : "请求失败，请检查连接";
  if (!(cause instanceof ApiError)) return reason;
  const id = cause.requestId ? " · 请求 " + cause.requestId : "";
  const uncertain = writing && (cause.unknownOutcome || ["BIRD_TIMEOUT", "BIRD_ACK_MISSING"].includes(cause.code ?? ""));
  return reason + (uncertain ? "。请核对运行状态和审计，切勿直接重复提交。" : "") + id;
}

export function dateText(value: string, full = false) {
  const date = new Date(value);
  if (!Number.isFinite(+date)) return "时间未知";
  const pad = (n: number) => String(n).padStart(2, "0");
  return (full ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` : "")
    + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
}

export function validTicket(value: { previewId: string; candidateHash: string }) {
  return typeof value.previewId === "string" && /^[a-f0-9-]{36}$/i.test(value.previewId)
    && typeof value.candidateHash === "string" && /^[a-f0-9]{64}$/i.test(value.candidateHash);
}

export function sameTarget(value: unknown, { node, revision }: BirdTarget) {
  if (!object(value) || value.nodeId !== node.id || !positiveInteger(value.inventoryRevision)) {
    throw new Error("响应与目标节点不一致，请重新读取。");
  }
  if (value.inventoryRevision !== revision) throw new Error("库存版本已变化，请刷新控制台后重试。");
}

function validProtocol(item: BirdProtocol) {
  return text(item?.name) && text(item.type) && text(item.state) && text(item.table) && text(item.since)
    && typeof item.info === "string" && typeof item.disabled === "boolean" && Array.isArray(item.channels)
    && item.channels.every(channel => text(channel?.name) && typeof channel.state === "string" && typeof channel.table === "string"
      && [channel.imported, channel.exported, channel.filtered].every(n => n === null || (Number.isSafeInteger(n) && n >= 0)));
}

export async function queryBird(target: BirdTarget, op: BirdQuery, args: BirdOptions = {}, signal?: AbortSignal) {
  const command = birdCommand(op, args);
  const params = new URLSearchParams({ op, ...command.args });
  // Syntax checks have a 65 s transport window, longer than ordinary reads.
  const timeoutMs = op === "disk-check" || op === "config-check" ? 75_000 : 50_000;
  const result = await api<BirdQueryResult>(endpoint(target.node.id) + "/query?" + params, { signal, timeoutMs });
  sameTarget(result, target);
  const paged = op === "routes" && args.summary !== "count";
  if (result.op !== op || result.command !== command.text || typeof result.output !== "string"
      || typeof result.empty !== "boolean" || typeof result.truncated !== "boolean"
      || !text(result.checkedAt) || !Number.isFinite(Date.parse(result.checkedAt))
      || result.page !== (paged ? Number(args.page ?? "1") : undefined)) {
    throw new Error("无法核对本次查询的命令、时间或页码，请重试。");
  }
  if ((op === "details" || op === "protocols")
      && (!Array.isArray(result.protocols) || !result.protocols.every(validProtocol)
        || result.empty !== (result.protocols.length === 0)
        || new Set(result.protocols.map(row => row.name)).size !== result.protocols.length
        || (args.protocol && (result.protocols.length !== 1 || result.protocols[0]?.name !== args.protocol)))) {
    throw new Error("协议列表不完整或目标不一致，无法确定运行状态。");
  }
  if (op === "symbols" && (!Array.isArray(result.symbols) || !result.symbols.every(s => text(s?.name) && text(s.kind)))) {
    throw new Error("符号目录不完整，请重新读取。");
  }
  return result;
}

export async function previewControl(target: BirdTarget, request: ControlRequest, signal: AbortSignal) {
  const { op, args } = request;
  const command = birdCommand(op, args);
  const review = await api<BirdControlPreview>(endpoint(target.node.id) + "/control/preview", {
    // State, syntax and disk checks finish before the review clock starts.
    method: "POST", body: JSON.stringify({ op, args, inventoryRevision: target.revision }), signal, mutationWait: false,
    timeoutMs: 180_000,
  });
  sameTarget(review, target);
  if (!validTicket(review) || review.valid !== true || review.op !== op || review.command !== command.text
      || review.nodeName !== target.node.name || review.protocolName !== args.protocol
      || review.risk !== birdControls[op][2] || !text(review.before) || !text(review.checkedAt)
      || !Number.isFinite(Date.parse(review.checkedAt))) throw new Error("预检信息不匹配，请重新核对操作。");
  return review;
}

export function applyControl(request: ControlRequest, review: BirdControlPreview) {
  const { candidateHash, inventoryRevision, nodeId, previewId, command } = review;
  if (birdCommand(request.op, request.args).text !== command) throw new Error("操作已改变，请重新预检。");
  return api<BirdControlReceipt>(endpoint(nodeId) + "/control", {
    method: "POST", body: JSON.stringify({ ...request, inventoryRevision, candidateHash, previewId }),
    verifyReceipt: value => object(value) && value.command === command,
  });
}

export function downloadText(name: string, data: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type: "text/plain;charset=utf-8" }));
  link.download = name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}
