import type { OspfPreviewResponse } from "@birdbox/contracts/api";
import { positiveInteger } from "../shared/receipt-shapes";
import { matchingScope } from "../shared/review-scope";

export interface NodeDiff {
  checked: boolean;
  changed: boolean;
  added: number;
  removed: number;
  unified: string;
  valid: boolean;
  error: string;
}

export interface ExpectedOspfReview {
  id: string;
  nodeIds: string[];
}

const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Keep usable diagnostics when a check fails, but only a complete list
 * covering the old and new domain may authorize a write. */
export function projectOspfReview(result: OspfPreviewResponse, revision: number | null, expected: ExpectedOspfReview) {
  const configs: Record<string, string> = Object.create(null);
  const diffs: Record<string, NodeDiff> = Object.create(null);
  const diagnostics = new Map(result.diagnostics?.map(item => [item.nodeId, item.message]));
  let error = "";
  const incomplete = "节点预检结果不完整或与受影响范围不符，请重新预检。";
  for (const item of Array.isArray(result.configs) ? result.configs : []) {
    if (!text(item?.nodeId)) { error ||= incomplete; continue; }
    if (Object.hasOwn(diffs, item.nodeId)) { error ||= "节点预检结果重复，请重新预检。"; continue; }
    if (typeof item.config === "string") configs[item.nodeId] = item.config;
    const checked = item.checked === true;
    const valid = item.validation?.ok === true;
    const diff = item.diff;
    diffs[item.nodeId] = {
      checked, valid,
      changed: diff?.changed === true,
      added: diff?.added ?? 0,
      removed: diff?.removed ?? 0,
      unified: diff?.unified ?? "",
      error: valid ? "" : item.validation?.stderr?.trim() || item.validation?.stdout?.trim()
        || diagnostics.get(item.nodeId) || "没有返回有效的检查结果",
    };
    if (!valid || (!checked && diff?.changed)) {
      error ||= "部分节点预检失败，请查看逐节点结果并修正后重新预检。";
    } else if (typeof item.checked !== "boolean" || typeof item.config !== "string" || typeof diff?.changed !== "boolean"
        || !count(diff.added) || !count(diff.removed) || typeof diff.unified !== "string") {
      error ||= incomplete;
    }
  }
  if (result.valid !== true) error ||= result.diagnostics?.[0]?.message || "部分节点预检失败，请查看逐节点结果并修正后重新预检。";
  else if (!text(result.previewId) || !text(result.candidateHash) || !Array.isArray(result.configs)) error ||= "服务端预检未返回完整应用凭据，请重新预检。";
  else if (!positiveInteger(revision) || result.inventoryRevision !== revision) error ||= "库存版本与当前草稿不符，请重新读取并核对服务端配置。";
  else if (result.domain?.id !== expected.id || !matchingScope(expected.nodeIds, Object.keys(diffs))) error ||= incomplete;
  return { configs, diffs, error };
}
