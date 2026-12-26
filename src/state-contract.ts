import { parseAuditPageQuery, type AuditEntry, type AuditPage, type AuditPageQuery } from "../packages/contracts/src/audit.js";
import { codedError, type BirdboxError } from "./errors.js";

export interface StateRecord<Value> {
  revision: number;
  value: Value;
}

/** A bounded, non-sensitive record of an HTTP mutation for operational audit. */
export type AuditEventRecord = Omit<AuditEntry, "id"> & { id?: number };

export interface StateMutationOutcome<Value, Result = unknown> {
  value?: Value;
  result?: Result;
}

export interface StateMutationResult<Value, Result = unknown> extends StateRecord<Value> {
  result: Result | undefined;
}

/** All related CAS operations must commit or roll back in the same transaction. */
export interface StateReplacement {
  key: string;
  /** Zero requests an insert-only companion, e.g. an immutable migration snapshot. */
  expectedRevision: number;
  value: unknown;
  checkOnly?: false;
}

/** Lock a dependency for the transaction without changing its revision. */
export type StateChange = StateReplacement | { key: string; expectedRevision: number; checkOnly: true };

export interface ReadOptions {
  /** Wait for an in-flight commit after losing its acknowledgement. */
  waitForWriter?: boolean;
}

export interface StateDatabase {
  initialize(): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  withLock<Result>(name: string, operation: () => Promise<Result> | Result, options?: LockOptions): Promise<Result>;
  readState<Value>(key: string, options?: ReadOptions): Promise<StateRecord<Value> | null>;
  createState<Value>(key: string, initialValue: Value): Promise<StateRecord<Value> | null>;
  mutateState<Value, Result>(
    key: string,
    initialValue: Value,
    mutator: (value: Value, revision: number) => Promise<StateMutationOutcome<Value, Result>> | StateMutationOutcome<Value, Result>,
  ): Promise<StateMutationResult<Value, Result>>;
  replaceState<Value>(key: string, expectedRevision: number, value: Value, ...companions: StateChange[]): Promise<StateRecord<Value>>;
  appendAuditEvent(event: AuditEventRecord): Promise<void>;
  listAuditEvents(limit?: number): Promise<AuditEventRecord[]>;
  listAuditPage(query: AuditPageQuery): Promise<AuditPage>;
}

export interface LockOptions {
  timeoutMs?: unknown;
}

// The state table uses a case-insensitive collation. Keep the same key
// equivalence and lock order in memory, on disk and inside multi-row writes.
export function stateKey(key: string): string {
  if (!/^[a-zA-Z0-9_.:-]{1,64}$/.test(key)) {
    throw codedError(500, "DATABASE_KEY_INVALID", "数据库状态键格式不合法");
  }
  return key.toLowerCase();
}

export function revisionNumber(value: unknown, increment = false): number {
  const revision = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || (increment && revision === Number.MAX_SAFE_INTEGER)) {
    throw codedError(500, "DATABASE_REVISION_INVALID", "数据库版本号无效或已超过安全整数范围");
  }
  return revision;
}

export function replacements(key: string, expectedRevision: number, value: unknown, companions: StateChange[]): StateChange[] {
  const entries: StateChange[] = [{ key, expectedRevision, value }, ...companions];
  const changes = entries.map((change, index): StateChange => {
    const id = stateKey(change.key);
    if (change.checkOnly) return { key: id, expectedRevision: revisionNumber(change.expectedRevision), checkOnly: true };
    return {
      key: id,
      expectedRevision: index > 0 && change.expectedRevision === 0 ? 0 : revisionNumber(change.expectedRevision, true),
      value: change.value,
    };
  });
  if (new Set(changes.map(row => row.key)).size !== changes.length) throw new Error("同一事务不能重复替换同一条状态");
  return changes.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

export function stateConflict(): BirdboxError {
  return codedError(409, "STATE_CONFLICT", "数据已被其他操作更新，请刷新后重试");
}

export const AUDIT_RETENTION = 50_000;

export function auditLimit(limit: number): number {
  return Math.max(1, Math.min(1000, Math.trunc(Number(limit) || 100)));
}

export function checkedAuditQuery(input: AuditPageQuery): AuditPageQuery {
  const query = parseAuditPageQuery(input);
  if (!query) throw codedError(400, "INVALID_AUDIT_QUERY", "审计检索参数不合法");
  return query;
}

export function auditPage(events: AuditEntry[], limit: number): AuditPage {
  const more = events.length > limit;
  return { events: events.slice(0, limit), nextBefore: more ? events[limit - 1]!.id : null };
}
