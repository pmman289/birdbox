import mysql, { type Pool, type PoolOptions, type ResultSetHeader, type RowDataPacket } from "mysql2/promise";

import type { AuditPage, AuditPageQuery } from "../packages/contracts/src/audit.js";
import { codedError } from "./errors.js";
import { MemoryDatabase } from "./memory-database.js";
import { appendAuditEvent, listAuditEvents, listAuditPage } from "./mysql-audit.js";
import { migrateMySqlSchema } from "./mysql-schema.js";
import { MySqlSessions, type MySqlExecutor } from "./mysql-session.js";
import { mysqlConfiguration, mysqlTlsEnabled, mysqlTlsOptions, positiveInteger } from "./mysql-settings.js";
import {
  replacements, revisionNumber, stateConflict, stateKey,
  type AuditEventRecord, type LockOptions, type ReadOptions, type StateDatabase,
  type StateMutationOutcome, type StateMutationResult, type StateRecord, type StateChange,
} from "./state-contract.js";

export type { BirdboxError } from "./errors.js";
export type * from "./state-contract.js";
export { MemoryDatabase };
export { validateMySqlTableContract, type MySqlTableMetadata } from "./mysql-schema.js";

interface DatabaseOptions {
  connectRetries?: unknown;
  connectRetryMs?: unknown;
  connectionLimit?: unknown;
  acquireTimeoutMs?: unknown;
  queryTimeoutMs?: unknown;
  ssl?: boolean;
}

interface StateRow extends RowDataPacket {
  revision: unknown;
  document: unknown;
}

const DEFAULT_CONNECT_RETRIES = 30;
const DEFAULT_CONNECT_RETRY_MS = 1_000;
const CREATE_STATE = `INSERT INTO birdbox_state (state_key, revision, document) VALUES (?, 1, ?)`;
const ENSURE_STATE = CREATE_STATE + " ON DUPLICATE KEY UPDATE state_key = state_key";
const SELECT_STATE = "SELECT revision, document FROM birdbox_state WHERE state_key = ?";

function encode(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw codedError(500, "DATABASE_DOCUMENT_INVALID", "状态必须可序列化为 JSON");
  return json;
}

function decode<Value>(row: StateRow): StateRecord<Value> {
  const revision = revisionNumber(row.revision);
  try {
    // jsonStrings keeps JSON strings distinguishable from encoded documents.
    const document = Buffer.isBuffer(row.document) ? row.document.toString("utf8") : row.document;
    const value = typeof document === "string" ? JSON.parse(document) : structuredClone(document);
    return { revision, value };
  } catch {
    // Native JSON parser errors can include an excerpt of a credential.
    throw codedError(500, "DATABASE_DOCUMENT_INVALID", "无法读取数据库 JSON 状态");
  }
}

export class MySqlDatabase implements StateDatabase {
  private readonly connectRetries: number;
  private readonly connectRetryMs: number;
  private readonly connectionLimit: number;
  private readonly pool: Pool;
  private readonly sessions: MySqlSessions;
  private initialization: Promise<void> | null = null;
  private closing?: Promise<void>;

  constructor(configuration: PoolOptions, options: DatabaseOptions = {}) {
    this.connectRetries = positiveInteger(options.connectRetries ?? DEFAULT_CONNECT_RETRIES, "MySQL 连接重试次数", { maximum: 300 });
    this.connectRetryMs = positiveInteger(options.connectRetryMs ?? DEFAULT_CONNECT_RETRY_MS, "MySQL 连接重试间隔", { minimum: 0, maximum: 60_000 });
    const acquireTimeoutMs = positiveInteger(options.acquireTimeoutMs ?? 15_000, "MySQL 连接借用超时", { maximum: 300_000 });
    const queryTimeoutMs = positiveInteger(options.queryTimeoutMs ?? 60_000, "MySQL 查询超时", { maximum: 300_000 });
    // A deployment holds one lock session and needs another one for writes.
    this.connectionLimit = Math.max(2, positiveInteger(options.connectionLimit ?? 10, "MySQL 连接池大小", { maximum: 100 }));
    this.pool = mysql.createPool({
      ...configuration,
      waitForConnections: true,
      connectionLimit: this.connectionLimit,
      queueLimit: Math.max(128, this.connectionLimit * 16),
      charset: "utf8mb4",
      timezone: "Z",
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
      supportBigNumbers: true,
      bigNumberStrings: true,
      jsonStrings: true,
      ssl: mysqlTlsOptions(configuration, options.ssl),
    });
    this.sessions = new MySqlSessions(this.pool, acquireTimeoutMs, queryTimeoutMs);
  }

  async initialize(): Promise<void> {
    this.initialization ??= this.#initialize().catch(error => {
      this.initialization = null;
      throw error;
    });
    return this.initialization;
  }

  async #initialize(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.sessions.run(async () => undefined);
        break;
      } catch (error) {
        if (attempt === this.connectRetries) {
          const code = String((error as { code?: string } | null)?.code ?? "");
          const reason = /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : "连接失败";
          throw codedError(503, "DATABASE_UNAVAILABLE", `无法连接 MySQL：${reason}`);
        }
        await new Promise(resolve => setTimeout(resolve, this.connectRetryMs));
      }
    }
    await this.sessions.withLock("schema-migrations", migrateMySqlSchema, { timeoutMs: 30_000 });
  }

  async ping(): Promise<boolean> {
    await this.sessions.run(connection => connection.query("SELECT 1"));
    return true;
  }

  close(): Promise<void> {
    return this.closing ??= this.pool.end();
  }

  withLock<Result>(name: string, operation: () => Promise<Result> | Result, options?: LockOptions): Promise<Result> {
    return this.sessions.withLock(name, () => operation(), options);
  }

  async readState<Value>(key: string, options: ReadOptions = {}): Promise<StateRecord<Value> | null> {
    const id = stateKey(key);
    const read = async (connection: MySqlExecutor) => {
      const sql = options.waitForWriter ? SELECT_STATE + " FOR UPDATE" : SELECT_STATE;
      const [rows] = await connection.execute<StateRow[]>(sql, [id]);
      return rows[0] ? decode<Value>(rows[0]) : null;
    };
    return options.waitForWriter ? this.sessions.transaction(read) : this.sessions.run(read);
  }

  async createState<Value>(key: string, initialValue: Value): Promise<StateRecord<Value> | null> {
    const args = [stateKey(key), encode(initialValue)];
    await this.sessions.run(connection => connection.execute(ENSURE_STATE, args));
    return this.readState(key);
  }

  async mutateState<Value, Result>(
    key: string,
    initialValue: Value,
    mutator: (value: Value, revision: number) => Promise<StateMutationOutcome<Value, Result>> | StateMutationOutcome<Value, Result>,
  ): Promise<StateMutationResult<Value, Result>> {
    const id = stateKey(key);
    const initial = encode(initialValue);
    return this.sessions.transaction(async connection => {
      // Acquire the row exclusively in the first statement, without INSERT
      // IGNORE's implicit conversion of invalid values or shared lock upgrade.
      await connection.execute(ENSURE_STATE, [id, initial]);
      const [rows] = await connection.execute<StateRow[]>(SELECT_STATE + " FOR UPDATE", [id]);
      if (!rows[0]) throw new Error("数据库状态初始化失败");
      const current = decode<Value>(rows[0]);
      const outcome = await mutator(structuredClone(current.value), current.revision);
      if (!outcome || !Object.hasOwn(outcome, "value")) return { ...current, result: outcome?.result };
      const revision = revisionNumber(current.revision, true) + 1;
      const value = outcome.value as Value;
      await connection.execute("UPDATE birdbox_state SET revision = revision + 1, document = ? WHERE state_key = ?", [encode(value), id]);
      return { value, result: outcome.result, revision };
    });
  }

  async replaceState<Value>(key: string, expectedRevision: number, value: Value, ...companions: StateChange[]): Promise<StateRecord<Value>> {
    const changes = replacements(key, expectedRevision, value, companions).map(change => change.checkOnly ? change : ({
      ...change, document: encode(change.value),
    }));
    const update = async (connection: MySqlExecutor) => {
      for (const change of changes) {
        if (change.checkOnly) {
          const [rows] = await connection.execute<RowDataPacket[]>(
            "SELECT revision FROM birdbox_state WHERE state_key = ? FOR UPDATE", [change.key],
          );
          if (!rows[0] || revisionNumber(rows[0].revision) !== change.expectedRevision) throw stateConflict();
          continue;
        }
        if (change.expectedRevision === 0) {
          try {
            await connection.execute(CREATE_STATE, [change.key, change.document]);
          } catch (error) {
            if ((error as { code?: string } | null)?.code === "ER_DUP_ENTRY") throw stateConflict();
            throw error;
          }
          continue;
        }
        const [result] = await connection.execute<ResultSetHeader>(
          "UPDATE birdbox_state SET revision = revision + 1, document = ? WHERE state_key = ? AND revision = ?",
          [change.document, change.key, change.expectedRevision],
        );
        if (result.affectedRows !== 1) throw stateConflict();
      }
    };
    if (companions.length) await this.sessions.transaction(update);
    else await this.sessions.run(update);
    return { value, revision: revisionNumber(expectedRevision, true) + 1 };
  }

  appendAuditEvent(event: AuditEventRecord): Promise<void> {
    return this.sessions.run(connection => appendAuditEvent(connection, event));
  }

  listAuditEvents(limit = 100): Promise<AuditEventRecord[]> {
    return this.sessions.run(connection => listAuditEvents(connection, limit));
  }

  listAuditPage(query: AuditPageQuery): Promise<AuditPage> {
    return this.sessions.run(connection => listAuditPage(connection, query));
  }
}

export function createDatabaseFromEnvironment(env: NodeJS.ProcessEnv = process.env): StateDatabase {
  if (env.NODE_ENV === "test" && env.BIRDBOX_DATABASE_URL === "memory:") return new MemoryDatabase();
  return new MySqlDatabase(mysqlConfiguration(env), {
    connectionLimit: env.BIRDBOX_DB_POOL_SIZE,
    connectRetries: env.BIRDBOX_DB_CONNECT_RETRIES,
    connectRetryMs: env.BIRDBOX_DB_CONNECT_RETRY_MS,
    acquireTimeoutMs: env.BIRDBOX_DB_ACQUIRE_TIMEOUT_MS,
    queryTimeoutMs: env.BIRDBOX_DB_QUERY_TIMEOUT_MS,
    ssl: mysqlTlsEnabled(env.BIRDBOX_DB_SSL),
  });
}
