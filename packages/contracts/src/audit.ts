import { isBirdControl, type BirdControl } from "./bird-operations.js";

/** A failed preflight still carries its node diagnostics in a 2xx response. */
export const AUDIT_OUTCOME_HEADER = "x-birdbox-audit-outcome";
export const PREVIEW_TRIGGER_HEADER = "x-birdbox-preview-trigger";
export const auditStages = ["auto_preview", "manual_preview", "preview", "commit"] as const;
export type AuditStage = typeof auditStages[number];
export function auditId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(value);
}

export function auditProtocolName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

// Only operations sharing a method and path need a separate discriminator.
const actions = [
  "setup_script", "rotate_credential", "save_ospf_draft", "apply_ospf",
  "source_policy_plan", "force_delete_node", "resync_node", "enable_session", "disable_session",
  "bird_edit", "bird_resync", "bird_repair", "bird_save", "bird_unpin", "bird_restore",
] as const;
const results = [
  "preflight_failed", "cleanup_pending", "commit_unknown", "rolled_back", "rollback_pending", "accepted", "bird_accepted", "bird_unverified",
] as const;
export type AuditAction = typeof actions[number] | BirdControl;
export type AuditResult = typeof results[number];

/** Legacy entries have neither field. Never project arbitrary text or keys from a payload. */
export interface AuditSemantics {
  action?: AuditAction;
  result?: AuditResult;
  stage?: AuditStage;
  objectId?: string;
  protocolName?: string;
  nodeIds?: string[];
  previewGroup?: string;
}

export function auditSemantics(value: unknown): AuditSemantics {
  if (!value || typeof value !== "object") return {};
  const { action, result, stage, objectId, protocolName, nodeIds, previewGroup } = value as AuditSemantics;
  return {
    ...(action && (isBirdControl(action) || actions.includes(action)) ? { action } : {}),
    ...(result && results.includes(result) ? { result } : {}),
    ...(stage && auditStages.includes(stage) ? { stage } : {}),
    ...(auditId(objectId) ? { objectId } : {}),
    ...(auditProtocolName(protocolName) ? { protocolName } : {}),
    ...(Array.isArray(nodeIds) && nodeIds.length && nodeIds.length <= 1000 && nodeIds.every(auditId)
      ? { nodeIds: [...new Set(nodeIds)].sort() } : {}),
    ...(typeof previewGroup === "string" && /^[a-f0-9]{32}$/.test(previewGroup) ? { previewGroup } : {}),
  };
}

/** Stable ordering by the database key, including multiple events in the same millisecond. */
export interface AuditEntry extends AuditSemantics {
  /** Decimal text preserves the full unsigned BIGINT range in the browser. */
  id: string;
  occurredAt: string;
  requestId: string;
  actor: "admin" | "anonymous" | "system";
  method: string;
  path: string;
  status: number;
  /** Coarse filter. Errors include rejected preflights and writes requiring verification. */
  outcome: "success" | "error";
  remoteAddress: string | null;
  userAgent: string | null;
  detail: string | null;
}

export interface AuditPageQuery {
  limit: number;
  /** Exclusive cursor returned by the previous page. */
  before?: string;
  outcome?: AuditEntry["outcome"];
  actor?: AuditEntry["actor"];
  search?: string;
  objectId?: string;
  nodeId?: string;
  stage?: AuditStage;
  from?: string;
  until?: string;
}

export interface AuditPage {
  events: AuditEntry[];
  nextBefore: string | null;
}

const queryKeys = new Set(["limit", "before", "actor", "outcome", "search", "objectId", "nodeId", "stage", "from", "until"]);
const maxId = "18446744073709551615";

/** Parse HTTP query strings and validate the same values at the storage boundary. */
export function parseAuditPageQuery(raw: unknown): AuditPageQuery | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)
    || Object.keys(raw).some(key => !queryKeys.has(key))) return null;
  const { limit = 25, before, actor, outcome, search, stage } = raw as Record<string, unknown>;
  const size = typeof limit === "string" && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 100) return null;
  const query: AuditPageQuery = { limit: size };
  const fields = raw as Record<string, unknown>;
  for (const key of ["nodeId", "objectId"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    if (!auditId(value)) return null;
    query[key] = value;
  }
  if (stage !== undefined) {
    if (!auditStages.includes(stage as AuditStage)) return null;
    query.stage = stage as AuditStage;
  }
  for (const key of ["from", "until"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return null;
    query[key] = value;
  }
  if (query.from && query.until && query.from >= query.until) return null;
  if (before !== undefined) {
    if (typeof before !== "string" || !/^[1-9]\d{0,19}$/.test(before)
      || (before.length === maxId.length && before > maxId)) return null;
    query.before = before;
  }
  if (actor !== undefined) {
    if (actor !== "admin" && actor !== "anonymous" && actor !== "system") return null;
    query.actor = actor;
  }
  if (outcome !== undefined) {
    if (outcome !== "success" && outcome !== "error") return null;
    query.outcome = outcome;
  }
  if (search !== undefined) {
    if (typeof search !== "string" || /[\u0000-\u001f\u007f]/u.test(search) || search.trim().length > 120) return null;
    if (search.trim()) query.search = search.trim();
  }
  return query;
}
