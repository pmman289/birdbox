/** A failed preflight still carries its node diagnostics in a 2xx response. */
export const AUDIT_OUTCOME_HEADER = "x-birdbox-audit-outcome";

// Only operations sharing a method and path need a separate discriminator.
const actions = [
  "setup_script", "rotate_credential", "save_ospf_draft", "apply_ospf",
  "source_policy_plan", "force_delete_node", "resync_node", "enable_session", "disable_session",
] as const;
const results = [
  "preflight_failed", "cleanup_pending", "commit_unknown", "rolled_back", "rollback_pending", "accepted",
] as const;
export type AuditAction = typeof actions[number];
export type AuditResult = typeof results[number];

/** Legacy entries have neither field. Never project arbitrary text or keys from a payload. */
export interface AuditSemantics {
  action?: AuditAction;
  result?: AuditResult;
}

export function auditSemantics(value: unknown): AuditSemantics {
  if (!value || typeof value !== "object") return {};
  const { action, result } = value as AuditSemantics;
  return {
    ...(action && actions.includes(action) ? { action } : {}),
    ...(result && results.includes(result) ? { result } : {}),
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
}

export interface AuditPage {
  events: AuditEntry[];
  nextBefore: string | null;
}

const queryKeys = new Set(["limit", "before", "actor", "outcome", "search"]);
const maxId = "18446744073709551615";

/** Parse HTTP query strings and validate the same values at the storage boundary. */
export function parseAuditPageQuery(raw: unknown): AuditPageQuery | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)
    || Object.keys(raw).some(key => !queryKeys.has(key))) return null;
  const { limit = 25, before, actor, outcome, search } = raw as Record<string, unknown>;
  const size = typeof limit === "string" && /^[1-9]\d{0,2}$/.test(limit) ? Number(limit) : limit;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 100) return null;
  const query: AuditPageQuery = { limit: size };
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
