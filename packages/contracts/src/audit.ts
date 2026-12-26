/** Stable ordering by the database key, including multiple events in the same millisecond. */
export interface AuditEntry {
  /** Decimal text preserves the full unsigned BIGINT range in the browser. */
  id: string;
  occurredAt: string;
  requestId: string;
  actor: "admin" | "anonymous" | "system";
  method: string;
  path: string;
  status: number;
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
