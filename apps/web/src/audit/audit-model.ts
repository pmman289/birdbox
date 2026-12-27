import type { IconName } from "../shared/UiIcon.vue";
import type { AuditEntry, AuditPage, AuditResult, AuditStage } from "@birdbox/contracts/audit";
import { auditSemantics, parseAuditPageQuery } from "../../../../packages/contracts/src/audit.js";

export { operationLabel } from "../../../../packages/contracts/src/audit-operations.js";

export type AuditFilters = {
  search: string;
  actor: AuditEntry["actor"] | "";
  outcome: AuditEntry["outcome"] | "";
  nodeId?: string;
  objectId?: string;
  stage?: AuditStage | "";
  from?: string;
  until?: string;
};
export const stageNames: Record<AuditStage, string> = {
  auto_preview: "自动预检", manual_preview: "手动预检", preview: "其他预检", commit: "提交",
};

/** Only fold adjacent, identical previews on this page. Keep the full event
 * order for the inspector, issue count, copy action and pagination. */
export function previewRuns(entries: AuditEntry[]) {
  const runs: Array<{ start: number; count: number }> = [];
  let last = "";
  for (const [index, entry] of entries.entries()) {
    const key = entry.previewGroup && entry.stage && entry.stage !== "commit" ? JSON.stringify([
      entry.previewGroup, entry.stage, entry.path, entry.actor, entry.remoteAddress, entry.userAgent,
      entry.method, entry.action, entry.objectId, entry.protocolName, entry.nodeIds, entry.outcome, entry.result, entry.status,
      new Date(entry.occurredAt).toDateString(),
    ]) : "";
    const prior = runs.at(-1);
    if (prior && key && key === last) { prior.count++; runs.push(prior); }
    else runs.push({ start: index, count: 1 });
    last = key;
  }
  return runs;
}
export const actorNames = { admin: "管理员", anonymous: "未认证", system: "系统" } as const;

interface Presentation {
  label: string;
  tone: "error" | "warning" | "success" | "accepted";
  guidance?: string;
}
const results: Record<AuditResult | AuditEntry["outcome"], Presentation> = {
  success: { label: "成功", tone: "success" },
  error: { label: "失败", tone: "error" },
  preflight_failed: { label: "预检未通过", tone: "error", guidance: "候选配置未通过检查。请查看预检详情，修正后重新预检。" },
  cleanup_pending: { label: "已提交待清理", tone: "warning", guidance: "库存已提交，控制器正在重试收尾。请核对恢复状态，避免重复提交。" },
  commit_unknown: { label: "提交结果未知", tone: "warning", guidance: "控制器未能确认提交结果。请先核对最新配置、凭据或登录状态，避免重复提交。" },
  rolled_back: { label: "失败已回滚", tone: "error", guidance: "本次变更失败，控制器已完成回滚。请核对节点状态后重新预检。" },
  rollback_pending: { label: "回滚未完成", tone: "warning", guidance: "部分节点仍需恢复。请先检查恢复进度和节点状态。" },
  bird_accepted: { label: "BIRD 已受理", tone: "accepted", guidance: "请在 BIRD 运维中检查服务、协议与路由状态。" },
  bird_unverified: { label: "待核实", tone: "warning", guidance: "操作已提交，节点结果尚未核实。请先检查运行状态，避免重复执行。" },
  accepted: { label: "已受理", tone: "accepted", guidance: "控制器已接收升级任务。请在节点详情或批量升级进度中核对实际运行版本。" },
};

export function resultPresentation(event: Pick<AuditEntry, "result" | "outcome">): Presentation {
  return results[event.result ?? event.outcome];
}

export function operationIcon({ path }: Pick<AuditEntry, "path">): IconName {
  switch (path.split("/")[2]) {
    case "auth": return "lock";
    case "agent": return "arrowUp";
    case "nodes": return "server";
    case "ospf": return "topology";
    case "ibgp-domains": return "network";
    case "peers":
    case "sessions": return "globe";
    case "rpki": return "shield";
    default: return "policy";
  }
}

export function auditPath(filters: AuditFilters, before?: string): string {
  function instant(value?: string) {
    if (!value) return;
    if (!Number.isFinite(Date.parse(value))) throw new Error("请输入完整时间");
    return new Date(value).toISOString();
  }
  const query = parseAuditPageQuery({
    before, actor: filters.actor || undefined, outcome: filters.outcome || undefined,
    stage: filters.stage || undefined, objectId: filters.objectId?.trim() || undefined, nodeId: filters.nodeId?.trim() || undefined,
    from: instant(filters.from), until: instant(filters.until),
    search: filters.search, limit: 25,
  });
  if (!query) throw new Error("请检查节点和对象 ID，并确认起始时间早于结束时间");
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  return "/api/audit/page?" + params;
}

function validEntry(value: unknown): value is AuditEntry {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<AuditEntry>;
  const semantics = auditSemantics(row);
  return typeof row.id === "string" && Boolean(parseAuditPageQuery({ before: row.id }))
    && row.action === semantics.action && row.result === semantics.result
    && row.stage === semantics.stage && row.objectId === semantics.objectId && row.previewGroup === semantics.previewGroup
    && row.protocolName === semantics.protocolName
    && (row.nodeIds === undefined || (!!semantics.nodeIds && row.nodeIds.length === semantics.nodeIds.length))
    && typeof row.actor === "string" && Object.hasOwn(actorNames, row.actor)
    && typeof row.occurredAt === "string" && Number.isFinite(Date.parse(row.occurredAt))
    && typeof row.requestId === "string" && typeof row.path === "string" && typeof row.method === "string"
    && typeof row.status === "number" && Number.isSafeInteger(row.status)
    && (row.outcome === "error" || row.outcome === "success")
    && [row.detail, row.remoteAddress, row.userAgent].every(item => item === null || typeof item === "string");
}

export function readPage(value: unknown, before?: string): AuditPage {
  const page = value as Partial<AuditPage> | null;
  if (page && Array.isArray(page.events) && page.events.length <= 25 && page.events.every(validEntry)) {
    let last = before;
    for (const event of page.events) {
      if (last && BigInt(event.id) >= BigInt(last)) throw new Error("记录顺序不正确，请刷新审计记录");
      last = event.id;
    }
    if (page.nextBefore === null || (page.events.length > 0 && typeof page.nextBefore === "string" && page.nextBefore === last)) {
      return { events: page.events, nextBefore: page.nextBefore };
    }
  }
  throw new Error("控制器返回的审计记录不完整，请重试");
}
