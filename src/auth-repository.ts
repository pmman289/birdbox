import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { activeSessions, emptyAuthState, sessionForToken, validateStoredState, type AuthState } from "./auth-state.js";
import { codedError } from "./errors.js";
import { logger } from "./logger.js";
import type { StateDatabase, StateMutationOutcome } from "./state-contract.js";
import { stateConflict, stateKey } from "./state-contract.js";
import { replaceAndConfirm, sameStoredValue } from "./state-confirmation.js";

interface PendingAuthWrite<Result> {
  revision: number;
  next: AuthState;
  result: Result | undefined;
}

function confirmsNewSession<Result>(pending: PendingAuthWrite<Result>, state: AuthState): boolean {
  // A concurrent sign-in can advance the row before our locking read. Only
  // the fresh token from this write can prove ownership of its own session.
  const issued = sessionForToken(pending.next, pending.result);
  return !!issued && isDeepStrictEqual(state.password, pending.next.password)
    && isDeepStrictEqual(sessionForToken(state, pending.result), issued);
}

interface ImportStatus {
  version: 1;
  completed: boolean;
}

export interface AuthOptions {
  database: StateDatabase;
  dataDir: string;
  sessionTtlMs?: number;
  stateKey?: string;
  legacyImportStateKey?: string | null;
}

async function legacyAccount(file: string): Promise<AuthState | null> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(error => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const { size } = await handle.stat().then(stat => {
      if (!stat.isFile() || stat.size < 1 || stat.size > 1024 * 1024) throw new Error("旧认证文件不合法或过大");
      return stat;
    });
    const buffer = Buffer.alloc(size + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read !== size) throw new Error("读取时旧认证文件已更改");
    let value: unknown;
    try { value = JSON.parse(buffer.toString("utf8", 0, size)); }
    catch { throw new Error("旧认证文件 JSON 不合法，请从备份恢复"); }
    // Old disk sessions are never credentials for the new database.
    return { ...validateStoredState(value), sessions: [] };
  } finally {
    await handle.close();
  }
}

function compact(state: AuthState): AuthState {
  const active = activeSessions(state);
  return active.length === state.sessions.length ? state : { ...state, sessions: active };
}

/** Serialize initialization per store. Across stores, the marker and auth row
 * use one conditional transaction, so setup, migration and resets cannot mix. */
export class AuthRepository {
  readonly #database: StateDatabase;
  readonly #key: string;
  readonly #marker: string;
  readonly #path: string;
  #initializing: Promise<void> | undefined;
  #sweep: Promise<AuthState> | undefined;

  constructor(options: AuthOptions) {
    this.#database = options.database;
    this.#key = stateKey(options.stateKey ?? "auth");
    this.#marker = stateKey(options.legacyImportStateKey ?? "migration_" +
      createHash("sha256").update(options.stateKey ?? "auth").digest("hex").slice(0, 48));
    if (this.#key === this.#marker) throw new Error("认证状态与迁移标记必须使用不同的键");
    this.#path = path.join(options.dataDir, "auth.json");
  }

  initialize(): Promise<void> {
    this.#initializing ??= this.#initialize().catch(error => {
      this.#initializing = undefined;
      throw error;
    });
    return this.#initializing;
  }

  async #initialize(): Promise<void> {
    await this.#database.initialize();
    await this.#database.createState(this.#key, emptyAuthState());
    await this.#database.createState<ImportStatus>(this.#marker, { version: 1, completed: false });
    for (let attempt = 0; attempt < 4; attempt++) {
      const record = await this.#database.readState<unknown>(this.#key);
      const marker = await this.#database.readState<ImportStatus>(this.#marker);
      if (!record) throw new Error("Birdbox 认证状态初始化失败");
      if (marker?.value?.version !== 1 || typeof marker.value.completed !== "boolean") {
        throw new Error("Birdbox 认证迁移状态格式无效，请从备份恢复");
      }
      const current = compact(validateStoredState(record.value));
      if (marker.value.completed && isDeepStrictEqual(record.value, current)) return;
      const next = !current.configured && !marker.value.completed
        ? await legacyAccount(this.#path) ?? current
        : current;
      try {
        await replaceAndConfirm(this.#database, this.#key, record.revision, next, ...marker.value.completed ? [] : [{
          key: this.#marker, expectedRevision: marker.revision, value: { version: 1, completed: true },
        }]);
        return;
      } catch (error) {
        if ((error as { code?: string })?.code !== "STATE_CONFLICT") throw error;
      }
    }
    throw stateConflict();
  }

  async read(): Promise<AuthState> {
    await this.initialize();
    const row = await this.#database.readState<unknown>(this.#key);
    if (!row) throw new Error("Birdbox 认证状态不存在");
    const state = validateStoredState(row.value);
    if (!state.sessions.some(session => session.expiresAt <= Date.now())) return state;
    // Re-read under the write lock. Never persist a stale copy over logout
    // or password rotation. Only overlapping cleanup jobs are shared.
    this.#sweep ??= this.#database.mutateState<AuthState, void>(this.#key, emptyAuthState(), value => {
      const next = compact(validateStoredState(value));
      return isDeepStrictEqual(next, value) ? {} : { value: next };
    }).then(result => validateStoredState(result.value)).finally(() => { this.#sweep = undefined; });
    return this.#sweep;
  }

  async update<Result>(operation: (state: AuthState) => StateMutationOutcome<AuthState, Result>): Promise<Result | undefined> {
    await this.initialize();
    let pending: PendingAuthWrite<Result> | undefined;
    try {
      const result = await this.#database.mutateState<AuthState, Result>(this.#key, emptyAuthState(), (value, revision) => {
        // The adapter can invoke the callback again after a complete rollback.
        pending = undefined;
        const current = compact(validateStoredState(value));
        const outcome = operation(current);
        const next = outcome.value ?? (isDeepStrictEqual(current, value) ? undefined : current);
        if (!next) return outcome;
        pending = { revision, next, result: outcome.result };
        return { value: next, result: outcome.result };
      });
      return result.result;
    } catch (error) {
      if (!pending) throw error;
      return this.#confirmWrite(pending, error);
    }
  }

  async #confirmWrite<Result>(pending: PendingAuthWrite<Result>, original: unknown): Promise<Result | undefined> {
    // Never replay a password change or a revocation after losing the ACK.
    let unchanged = false;
    try {
      const row = await this.#database.readState<AuthState>(this.#key, { waitForWriter: true });
      unchanged = row?.revision === pending.revision;
      if (row && row.revision > pending.revision) {
        const confirmed = typeof pending.result === "string"
          ? confirmsNewSession(pending, validateStoredState(row.value))
          : row.revision === pending.revision + 1 && sameStoredValue(row.value, pending.next);
        if (confirmed) {
          logger.warn("认证写入响应丢失，已核对账号和会话", { revision: row.revision });
          return pending.result;
        }
      }
    } catch {
      // The database error or a corrupted row may itself contain credentials.
      logger.warn("认证写入结果核对失败", { revision: pending.revision });
    }
    if (unchanged) throw original;
    throw codedError(503, "AUTH_COMMIT_OUTCOME_UNKNOWN", "暂时无法确认账号变更结果。请刷新并核对登录状态，若已设置或更改密码，请尝试使用新密码登录。");
  }
}
