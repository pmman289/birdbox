import type { OspfPreviewResponse } from "@birdbox/contracts/api";

export interface NodeDiff {
  checked: boolean;
  changed: boolean;
  added: number;
  removed: number;
  unified: string;
  valid: boolean;
  error: string;
}

/** Preserve every node's output even if one failed or the aggregate ticket
 * cannot authorize a write. Older controllers may omit an inventory version. */
export function projectOspfReview(result: OspfPreviewResponse, revision: number | null) {
  const configs: Record<string, string> = Object.create(null);
  const diffs: Record<string, NodeDiff> = Object.create(null);
  const diagnostics = new Map(result.diagnostics?.map(item => [item.nodeId, item.message]));
  let error = "";
  for (const item of result.configs ?? []) {
    if (Object.hasOwn(diffs, item.nodeId)) error = "节点预检结果重复，请重新预检。";
    if (typeof item.config === "string") configs[item.nodeId] = item.config;
    const checked = item.checked !== false;
    const valid = item.validation?.ok === true;
    diffs[item.nodeId] = {
      checked, valid,
      changed: item.diff?.changed === true,
      added: item.diff?.added ?? 0,
      removed: item.diff?.removed ?? 0,
      unified: item.diff?.unified ?? "",
      error: valid ? "" : item.validation?.stderr?.trim() || item.validation?.stdout?.trim()
        || diagnostics.get(item.nodeId) || "没有返回有效的检查结果",
    };
    if (!valid || (!checked && item.diff?.changed)) error = "部分节点预检失败，请查看逐节点结果并修正后重新预检。";
  }
  if (!result.valid) error ||= result.diagnostics?.[0]?.message || "部分节点预检失败，请查看逐节点结果并修正后重新预检。";
  else if (!result.previewId || !result.candidateHash || !Array.isArray(result.configs)) error = "服务端预检未返回完整应用凭据，请重新预检。";
  else if (revision !== null && result.inventoryRevision !== revision) error = "库存版本与当前草稿不符，请重新读取并核对服务端配置。";
  return { configs, diffs, error };
}
