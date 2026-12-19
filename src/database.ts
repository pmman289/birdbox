import mysql, {
  type Pool,
  type PoolConnection,
  type PoolOptions,
  type ResultSetHeader,
  type RowDataPacket,
} from "mysql2/promise";

import { codedError, type BirdboxError } from "./errors.js";
import { migrateMySqlSchema } from "./mysql-schema.js";
import { mysqlConfiguration, positiveInteger } from "./mysql-settings.js";

export type { BirdboxError } from "./errors.js";
export { validateMySqlTableContract, type MySqlTableMetadata } from "./mysql-schema.js";

export interface StateRecord<Value> {
  revision: number;
  value: Value;
}

/** A bounded, non-sensitive record of an HTTP mutation for operational audit. */
export interface AuditEventRecord {
  id?: number;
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
  expectedRevision: number;
  value: unknown;
}

interface ReadOptions {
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
    mutator: (value: Value) => Promise<StateMutationOutcome<Value, Result>> | StateMutationOutcome<Value, Result>,
  ): Promise<StateMutationResult<Value, Result>>;
  replaceState<Value>(key: string, expectedRevision: number, value: Value, ...companions: StateReplacement[]): Promise<StateRecord<Value>>;
  appendAuditEvent(event: AuditEventRecord): Promise<void>;
  listAuditEvents(limit?: number): Promise<AuditEventRecord[]>;
}

interface LockOptions {
  timeoutMs?: unknown;
}

interface DatabaseOptions {
  connectRetries?: unknown;
  connectRetryMs?: unknown;
  connectionLimit?: unknown;
  ssl?: boolean;
}

interface StateRow extends RowDataPacket {
  revision: unknown;
  document: unknown;
}

interface AuditEventRow extends RowDataPacket {
  id: unknown;
  occurred_at: unknown;
  request_id: unknown;
  actor: unknown;
  method: unknown;
  path: unknown;
  status: unknown;
  outcome: unknown;
  remote_address: unknown;
  user_agent: unknown;
  detail: unknown;
}

interface LockRow extends RowDataPacket {
  acquired?: unknown;
  released?: unknown;
}

const DEFAULT_CONNECT_RETRIES = 30;
const DEFAULT_CONNECT_RETRY_MS = 1000;
const MIN_CONNECTION_LIMIT = 2;

function replacements(key: string, expectedRevision: number, value: unknown, companions: StateReplacement[]): StateReplacement[] {
  const changes = [{ key, expectedRevision, value }, ...companions];
  if (new Set(changes.map(row => row.key)).size !== changes.length) throw new Error("同一事务不能重复替换同一条状态");
  return changes.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function stateConflict(): BirdboxError {
  return codedError(409, "STATE_CONFLICT", "数据已被其他操作更新，请刷新后重试");
}

function parseDocument<Value>(value: unknown): Value | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return JSON.parse(value);
  if (Buffer.isBuffer(value)) return JSON.parse(value.toString("utf8"));
  return structuredClone(value) as Value;
}

export class MySqlDatabase implements StateDatabase {
  private readonly connectRetries: number;
  private readonly connectRetryMs: number;
  private readonly connectionLimit: number;
  private initialization: Promise<void> | null;
  private readonly pool: Pool;
  private auditWriteCount = 0;

  constructor(configuration: PoolOptions, options: DatabaseOptions = {}) {
    this.connectRetries = positiveInteger(options.connectRetries ?? DEFAULT_CONNECT_RETRIES, "MySQL 连接重试次数", { maximum: 300 });
    this.connectRetryMs = positiveInteger(options.connectRetryMs ?? DEFAULT_CONNECT_RETRY_MS, "MySQL 连接重试间隔", { minimum: 0, maximum: 60000 });
    // Deployment locks reserve one connection while state reads and writes use
    // another one, so a one-connection pool can never make forward progress.
    this.connectionLimit = Math.max(
      MIN_CONNECTION_LIMIT,
      positiveInteger(options.connectionLimit ?? 10, "MySQL 连接池大小", { maximum: 100 }),
    );
    this.initialization = null;
    this.pool = mysql.createPool({
      ...configuration,
      waitForConnections: true,
      connectionLimit: this.connectionLimit,
      queueLimit: 0,
      charset: "utf8mb4",
      timezone: "Z",
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
      ssl: options.ssl ? {} : undefined,
    });
  }

  async initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = this.#initialize().catch((error) => {
        this.initialization = null;
        throw error;
      });
    }
    return this.initialization;
  }

  async #initialize(): Promise<void> {
    await this.#waitForConnection();
    await this.#withSessionLock("schema-migrations", migrateMySqlSchema, { timeoutMs: 30_000 });
  }

  async ping(): Promise<boolean> {
    await this.pool.query("SELECT 1");
    return true;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async withLock<Result>(
    name: string,
    operation: () => Promise<Result> | Result,
    options: LockOptions = {},
  ): Promise<Result> {
    return this.#withSessionLock(name, () => operation(), options);
  }

  async #withSessionLock<Result>(
    name: string,
    operation: (connection: PoolConnection) => Promise<Result> | Result,
    options: LockOptions,
  ): Promise<Result> {
    const lockName = `birdbox:${String(name)}`.slice(0, 64);
    const timeoutMs = positiveInteger(options.timeoutMs ?? 0, "数据库锁超时", { minimum: 0, maximum: 60000 });
    const timeoutSeconds = Math.ceil(timeoutMs / 1000);
    const connection = await this.pool.getConnection();
    let acquired = false;
    let reusable = false;
    try {
      const [rows] = await connection.execute<LockRow[]>("SELECT GET_LOCK(?, ?) AS acquired", [lockName, timeoutSeconds]);
      const result = rows[0]?.acquired;
      if (result === 0 || result === "0") {
        reusable = true;
        throw codedError(409, "DEPLOYMENT_LOCKED", "另一个 Birdbox 部署正在进行");
      }
      if (Number(result) !== 1) throw codedError(503, "DATABASE_LOCK_FAILED", "数据库未能确认部署锁状态");
      acquired = true;
      return await operation(connection);
    } finally {
      if (acquired) {
        try {
          const [rows] = await connection.execute<LockRow[]>("SELECT RELEASE_LOCK(?) AS released", [lockName]);
          reusable = Number(rows[0]?.released) === 1;
        } catch {
          // Preserve the original operation outcome even if the release reply is lost.
        }
      }
      // MySQL named locks belong to a session and can outlive a pool checkout.
      if (reusable) connection.release();
      else connection.destroy();
    }
  }

  async readState<Value>(key: string, options: ReadOptions = {}): Promise<StateRecord<Value> | null> {
    const read = async (connection: PoolConnection | Pool) => {
      const sql = "SELECT revision, document FROM birdbox_state WHERE state_key = ?";
      const [rows] = await connection.execute<StateRow[]>(options.waitForWriter ? sql + " FOR UPDATE" : sql, [key]);
      const row = rows[0];
      return row ? { revision: Number(row.revision), value: parseDocument<Value>(row.document) as Value } : null;
    };
    return options.waitForWriter ? this.#transaction(read) : read(this.pool);
  }

  async createState<Value>(key: string, initialValue: Value): Promise<StateRecord<Value> | null> {
    await this.pool.execute(
      "INSERT IGNORE INTO birdbox_state (state_key, revision, document) VALUES (?, 1, ?)",
      [key, JSON.stringify(initialValue)],
    );
    return this.readState(key);
  }

  async mutateState<Value, Result>(
    key: string,
    initialValue: Value,
    mutator: (value: Value) => Promise<StateMutationOutcome<Value, Result>> | StateMutationOutcome<Value, Result>,
  ): Promise<StateMutationResult<Value, Result>> {
    return this.#transaction(async connection => {
      await connection.execute(
        "INSERT IGNORE INTO birdbox_state (state_key, revision, document) VALUES (?, 1, ?)",
        [key, JSON.stringify(initialValue)],
      );
      const [rows] = await connection.execute<StateRow[]>(
        "SELECT revision, document FROM birdbox_state WHERE state_key = ? FOR UPDATE",
        [key],
      );
      const row = rows[0];
      if (!row) throw new Error(`状态 ${key} 初始化失败`);
      const revision = Number(row.revision);
      const current = parseDocument<Value>(row.document) as Value;
      const outcome = await mutator(structuredClone(current));
      const changed = outcome && Object.hasOwn(outcome, "value");
      const value: Value = changed ? outcome.value as Value : current;
      if (changed) {
        await connection.execute(
          "UPDATE birdbox_state SET revision = revision + 1, document = ? WHERE state_key = ?",
          [JSON.stringify(value), key],
        );
      }
      return { value, result: outcome?.result, revision: revision + Number(changed) };
    });
  }

  async #transaction<T>(operation: (connection: PoolConnection) => Promise<T>): Promise<T> {
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const connection = await this.pool.getConnection();
      let reusable = false;
      try {
        await connection.beginTransaction();
        const result = await operation(connection);
        await connection.commit();
        reusable = true;
        return result;
      } catch (error) {
        try {
          await connection.rollback();
          reusable = true;
        } catch {
          // The transaction state is unknown. Close this session in finally.
        }
        const code = String((error as { code?: unknown } | null)?.code ?? "");
        const sqlState = String((error as { sqlState?: unknown } | null)?.sqlState ?? "");
        const retryable = code === "ER_LOCK_DEADLOCK" || code === "ER_LOCK_WAIT_TIMEOUT" || sqlState === "40001";
        if (!retryable || attempt + 1 >= maxAttempts) throw error;
      } finally {
        if (reusable) connection.release();
        else connection.destroy();
      }
      // Return the connection before backing off so other writes can progress.
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1) + Math.floor(Math.random() * 20)));
    }
    throw new Error("状态写入重试次数超限");
  }

  async replaceState<Value>(key: string, expectedRevision: number, value: Value, ...companions: StateReplacement[]): Promise<StateRecord<Value>> {
    const changes = replacements(key, expectedRevision, value, companions);
    const update = async (connection: PoolConnection | Pool) => {
      for (const change of changes) {
        const [result] = await connection.execute<ResultSetHeader>(
          "UPDATE birdbox_state SET revision = revision + 1, document = ? WHERE state_key = ? AND revision = ?",
          [JSON.stringify(change.value), change.key, change.expectedRevision],
        );
        if (result.affectedRows !== 1) throw stateConflict();
      }
    };
    if (companions.length) await this.#transaction(update);
    else await update(this.pool);
    return { value, revision: expectedRevision + 1 };
  }

  async appendAuditEvent(event: AuditEventRecord): Promise<void> {
    await this.pool.execute(
      `INSERT INTO birdbox_audit_events
        (occurred_at, request_id, actor, method, path, status, outcome, remote_address, user_agent, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        new Date(event.occurredAt),
        event.requestId,
        event.actor,
        event.method,
        event.path,
        event.status,
        event.outcome,
        event.remoteAddress,
        event.userAgent,
        event.detail === null ? null : JSON.stringify({ message: event.detail }),
      ],
    );
    // Keep the table bounded without adding a purge worker. The derived table
    // avoids MySQL's restriction on selecting from the table being deleted.
    this.auditWriteCount += 1;
    if (this.auditWriteCount % 100 === 0) {
      await this.pool.query(`
        DELETE FROM birdbox_audit_events
        WHERE id < (
          SELECT cutoff FROM (
            SELECT id AS cutoff FROM birdbox_audit_events ORDER BY id DESC LIMIT 1 OFFSET 49999
          ) AS retained
        )
      `);
    }
  }

  async listAuditEvents(limit = 100): Promise<AuditEventRecord[]> {
    const bounded = Math.max(1, Math.min(1000, Number(limit) || 100));
    const [rows] = await this.pool.execute<AuditEventRow[]>(
      `SELECT id, occurred_at, request_id, actor, method, path, status, outcome,
              remote_address, user_agent, detail
         FROM birdbox_audit_events ORDER BY id DESC LIMIT ?`,
      [bounded],
    );
    return rows.map((row) => {
      let detail: string | null = null;
      if (row.detail !== null && row.detail !== undefined) {
        try {
          const parsed = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail;
          detail = parsed && typeof parsed === "object" && "message" in parsed
            ? String((parsed as { message?: unknown }).message ?? "")
            : String(parsed ?? "");
        } catch {
          detail = String(row.detail);
        }
      }
      return {
        id: Number(row.id),
        occurredAt: new Date(row.occurred_at as string | number | Date).toISOString(),
        requestId: String(row.request_id),
        actor: String(row.actor) as AuditEventRecord["actor"],
        method: String(row.method),
        path: String(row.path),
        status: Number(row.status),
        outcome: String(row.outcome) as AuditEventRecord["outcome"],
        remoteAddress: row.remote_address == null ? null : String(row.remote_address),
        userAgent: row.user_agent == null ? null : String(row.user_agent),
        detail,
      };
    });
  }

  async #waitForConnection(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.connectRetries; attempt += 1) {
      try {
        const connection = await this.pool.getConnection();
        connection.release();
        return;
      } catch (error) {
        lastError = error;
        if (attempt < this.connectRetries) {
          await new Promise((resolve) => setTimeout(resolve, this.connectRetryMs));
        }
      }
    }
    const message = lastError instanceof Error ? lastError.message : "连接失败";
    throw new Error(`无法连接 MySQL：${message}`);
  }
}

export class MemoryDatabase implements StateDatabase {
  private readonly states: Map<string, StateRecord<unknown>>;
  private readonly stateQueues: Map<string, Promise<unknown>>;
  private readonly locks: Set<string>;
  private readonly auditEvents: AuditEventRecord[];
  private nextAuditId = 1;

  constructor() {
    this.states = new Map();
    this.stateQueues = new Map();
    this.locks = new Set();
    this.auditEvents = [];
  }

  async initialize(): Promise<void> {}
  async ping(): Promise<boolean> { return true; }
  async close(): Promise<void> {}

  async withLock<Result>(name: string, operation: () => Promise<Result> | Result): Promise<Result> {
    if (this.locks.has(name)) throw codedError(409, "DEPLOYMENT_LOCKED", "另一个 Birdbox 部署正在进行");
    this.locks.add(name);
    try {
      return await operation();
    } finally {
      this.locks.delete(name);
    }
  }

  async readState<Value>(key: string, options: ReadOptions = {}): Promise<StateRecord<Value> | null> {
    if (options.waitForWriter) await this.stateQueues.get(key)?.catch(() => {});
    const state = this.states.get(key);
    return state ? { revision: state.revision, value: structuredClone(state.value) as Value } : null;
  }

  async createState<Value>(key: string, initialValue: Value): Promise<StateRecord<Value> | null> {
    return this.#queueState(key, async () => {
      if (!this.states.has(key)) this.states.set(key, { revision: 1, value: structuredClone(initialValue) });
      return this.readState<Value>(key);
    });
  }

  async mutateState<Value, Result>(
    key: string,
    initialValue: Value,
    mutator: (value: Value) => Promise<StateMutationOutcome<Value, Result>> | StateMutationOutcome<Value, Result>,
  ): Promise<StateMutationResult<Value, Result>> {
    return this.#queueState(key, async () => {
      const state = this.states.get(key) ?? { revision: 1, value: structuredClone(initialValue) };
      const outcome = await mutator(structuredClone(state.value) as Value);
      if (outcome && Object.hasOwn(outcome, "value")) {
        state.value = structuredClone(outcome.value);
        state.revision += 1;
      }
      this.states.set(key, state);
      return { value: structuredClone(state.value) as Value, result: outcome?.result, revision: state.revision };
    });
  }

  async replaceState<Value>(key: string, expectedRevision: number, value: Value, ...companions: StateReplacement[]): Promise<StateRecord<Value>> {
    const changes = replacements(key, expectedRevision, value, companions);
    const commit = (index: number): Promise<StateRecord<Value>> => {
      const next = changes[index];
      if (next) return this.#queueState(next.key, () => commit(index + 1));
      // Validate and clone all rows before changing any. There is no await
      // between writes, so a partial commit is never visible to readers.
      const checked = changes.map(change => {
        if (this.states.get(change.key)?.revision !== change.expectedRevision) throw stateConflict();
        return { key: change.key, revision: change.expectedRevision + 1, value: structuredClone(change.value) };
      });
      for (const { key, revision, value } of checked) this.states.set(key, { revision, value });
      return Promise.resolve({ value: structuredClone(value), revision: expectedRevision + 1 });
    };
    return commit(0);
  }

  async appendAuditEvent(event: AuditEventRecord): Promise<void> {
    this.auditEvents.push({ ...structuredClone(event), id: this.nextAuditId++ });
    if (this.auditEvents.length > 50_000) this.auditEvents.splice(0, this.auditEvents.length - 50_000);
  }

  async listAuditEvents(limit = 100): Promise<AuditEventRecord[]> {
    const bounded = Math.max(1, Math.min(1000, Number(limit) || 100));
    return structuredClone(this.auditEvents.slice(-bounded).reverse());
  }

  #queueState<Result>(key: string, operation: () => Promise<Result> | Result): Promise<Result> {
    const previous = this.stateQueues.get(key) ?? Promise.resolve();
    const queued = previous.catch(() => undefined).then(operation);
    this.stateQueues.set(key, queued);
    queued.finally(() => {
      if (this.stateQueues.get(key) === queued) this.stateQueues.delete(key);
    }).catch(() => undefined);
    return queued;
  }
}

export function createDatabaseFromEnvironment(env: NodeJS.ProcessEnv = process.env): StateDatabase {
  if (env.NODE_ENV === "test" && env.BIRDBOX_DATABASE_URL === "memory:") return new MemoryDatabase();
  const configuration = mysqlConfiguration(env);
  return new MySqlDatabase(configuration, {
    connectionLimit: env.BIRDBOX_DB_POOL_SIZE ?? 10,
    connectRetries: env.BIRDBOX_DB_CONNECT_RETRIES ?? DEFAULT_CONNECT_RETRIES,
    connectRetryMs: env.BIRDBOX_DB_CONNECT_RETRY_MS ?? DEFAULT_CONNECT_RETRY_MS,
    ssl: env.BIRDBOX_DB_SSL === "true",
  });
}
