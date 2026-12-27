import { auditSemantics, type AuditEntry, type AuditPage, type AuditPageQuery } from "../packages/contracts/src/audit.js";
import { auditSearchLiteral, operationLabel } from "../packages/contracts/src/audit-operations.js";
import { codedError } from "./errors.js";
import {
  AUDIT_RETENTION, auditLimit, auditPage, checkedAuditQuery, replacements, revisionNumber, stateConflict, stateKey,
  type AuditEventRecord, type ReadOptions, type StateDatabase, type StateMutationOutcome,
  type StateMutationResult, type StateRecord, type StateChange,
} from "./state-contract.js";

/** Isolated test adapter. Reserve every affected key before awaiting a writer.
 * A confirmation read of any companion must see the whole queued transaction. */
export class MemoryDatabase implements StateDatabase {
  private readonly states = new Map<string, StateRecord<unknown>>();
  readonly #writers = new Map<string, Promise<void>>();
  readonly #locks = new Set<string>();
  readonly #audit: AuditEventRecord[] = [];
  #nextAuditId = 1;

  async initialize(): Promise<void> {}
  async ping(): Promise<boolean> { return true; }
  async close(): Promise<void> {}

  async withLock<Result>(name: string, operation: () => Promise<Result> | Result): Promise<Result> {
    if (this.#locks.has(name)) throw codedError(409, "DEPLOYMENT_LOCKED", "另一个 Birdbox 部署正在进行");
    this.#locks.add(name);
    try {
      return await operation();
    } finally {
      this.#locks.delete(name);
    }
  }

  async readState<Value>(key: string, options: ReadOptions = {}): Promise<StateRecord<Value> | null> {
    const id = stateKey(key);
    if (options.waitForWriter) await this.#writers.get(id);
    const state = this.states.get(id);
    return state ? structuredClone(state) as StateRecord<Value> : null;
  }

  async createState<Value>(key: string, initialValue: Value): Promise<StateRecord<Value>> {
    const id = stateKey(key);
    const initial = structuredClone(initialValue);
    return this.#queue([id], () => {
      const record = this.states.get(id) ?? { revision: 1, value: initial };
      this.states.set(id, record);
      return structuredClone(record) as StateRecord<Value>;
    });
  }

  async mutateState<Value, Result>(
    key: string,
    initialValue: Value,
    mutator: (value: Value, revision: number) => Promise<StateMutationOutcome<Value, Result>> | StateMutationOutcome<Value, Result>,
  ): Promise<StateMutationResult<Value, Result>> {
    const id = stateKey(key);
    const initial = structuredClone(initialValue);
    return this.#queue([id], async () => {
      const current = this.states.get(id) ?? { revision: 1, value: initial };
      const outcome = await mutator(structuredClone(current.value) as Value, current.revision);
      const record = outcome && Object.hasOwn(outcome, "value")
        ? { revision: revisionNumber(current.revision, true) + 1, value: structuredClone(outcome.value) }
        : current;
      this.states.set(id, record);
      return { value: structuredClone(record.value) as Value, result: outcome?.result, revision: record.revision };
    });
  }

  async replaceState<Value>(key: string, expectedRevision: number, value: Value, ...companions: StateChange[]): Promise<StateRecord<Value>> {
    const changes = structuredClone(replacements(key, expectedRevision, value, companions));
    return this.#queue(changes.map(change => change.key), () => {
      for (const change of changes) {
        if ((this.states.get(change.key)?.revision ?? 0) !== change.expectedRevision) throw stateConflict();
      }
      // No await between the checks and the writes. No row is visible on a
      // failed transaction, including an insert-only archive.
      for (const change of changes) {
        if (change.checkOnly) continue;
        this.states.set(change.key, { revision: change.expectedRevision + 1, value: change.value });
      }
      return structuredClone(this.states.get(stateKey(key))!) as StateRecord<Value>;
    });
  }

  async appendAuditEvent(event: AuditEventRecord): Promise<void> {
    const id = this.#nextAuditId++;
    const { action, result, stage, objectId, protocolName, nodeIds, previewGroup, ...fields } = event;
    this.#audit[(id - 1) % AUDIT_RETENTION] = { ...structuredClone(fields), ...auditSemantics(event), id };
  }

  async listAuditEvents(limit = 100): Promise<AuditEventRecord[]> {
    return Array.from({ length: Math.min(auditLimit(limit), this.#audit.length) }, (_, offset) =>
      structuredClone(this.#audit[(this.#nextAuditId - 2 - offset) % AUDIT_RETENTION]!));
  }

  async listAuditPage(input: AuditPageQuery): Promise<AuditPage> {
    const { before, outcome, actor, search, limit, stage, nodeId, objectId, from, until } = checkedAuditQuery(input);
    const cursor = before && BigInt(before);
    const keyword = search && auditSearchLiteral(search);
    const events: AuditEntry[] = [];
    for (let offset = 0; offset < this.#audit.length && events.length <= limit; offset++) {
      const event = this.#audit[(this.#nextAuditId - 2 - offset) % AUDIT_RETENTION]!;
      if (cursor && BigInt(event.id!) >= cursor) continue;
      if (actor && event.actor !== actor) continue;
      if (outcome && event.outcome !== outcome) continue;
      if (stage && event.stage !== stage) continue;
      if (nodeId && !event.nodeIds?.includes(nodeId)) continue;
      if (objectId && event.objectId !== objectId) continue;
      if (from && event.occurredAt < from || until && event.occurredAt >= until) continue;
      if (keyword && !event.path.toLowerCase().includes(keyword) && !event.requestId.toLowerCase().includes(keyword)
        && !event.objectId?.toLowerCase().includes(keyword) && !event.protocolName?.toLowerCase().includes(keyword)
        && !(event.stage && operationLabel(event).toLowerCase().includes(keyword))) continue;
      events.push({ ...event, id: String(event.id) });
    }
    return auditPage(events, limit);
  }

  #queue<Result>(keys: string[], operation: () => Promise<Result> | Result): Promise<Result> {
    const result = Promise.all(keys.map(key => this.#writers.get(key))).then(operation);
    // The caller owns the rejection. Followers wait for completion only, and
    // never retain the previous result (potentially a full inventory).
    const release = () => {
      for (const key of keys) if (this.#writers.get(key) === done) this.#writers.delete(key);
    };
    const done = result.then(release, release);
    for (const key of keys) this.#writers.set(key, done);
    return result;
  }
}
