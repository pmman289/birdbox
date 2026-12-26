import { setTimeout as schedule } from "node:timers";
import type { ExecuteValues, Pool, PoolConnection, QueryResult, RowDataPacket } from "mysql2/promise";
import { codedError } from "./errors.js";
import { logger } from "./logger.js";
import { positiveInteger } from "./mysql-settings.js";
import type { LockOptions } from "./state-contract.js";

interface LockRow extends RowDataPacket {
  acquired?: unknown;
  released?: unknown;
}

const MAX_ATTEMPTS = 8;

function retryable(error: unknown): boolean {
  const { code, sqlState } = (error ?? {}) as { code?: string; sqlState?: string };
  return code === "ER_LOCK_DEADLOCK" || code === "ER_LOCK_WAIT_TIMEOUT" || sqlState === "40001";
}

/** A timeout never returns the affected MySQL session to the pool. Closing
 * the socket is essential: a pending SQL statement may still be executing. */
class Session {
  discard = false;
  #expired = false;

  constructor(readonly connection: PoolConnection, readonly timeoutMs: number) {}

  async #command<T>(run: () => Promise<T>, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.#expired) throw codedError(503, "DATABASE_TIMEOUT", "数据库会话已超时");
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = schedule(() => {
            this.discard = this.#expired = true;
            reject(codedError(503, "DATABASE_TIMEOUT", "数据库操作超时"));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  query<T extends QueryResult>(sql: string) {
    return this.#command(() => this.connection.query<T>(sql));
  }

  execute<T extends QueryResult>(sql: string, values: ExecuteValues, timeoutMs?: number) {
    return this.#command(() => this.connection.execute<T>(sql, values), timeoutMs);
  }

  async transaction<T>(operation: (session: Session) => Promise<T>): Promise<T> {
    this.discard = true;
    await this.#command(() => this.connection.beginTransaction());
    let value: T;
    try {
      value = await operation(this);
    } catch (error) {
      try {
        await this.#command(() => this.connection.rollback());
        this.discard = false;
      } catch {
        logger.warn("数据库回滚未确认，已丢弃连接");
      }
      throw error;
    }
    // Never repeat the mutator after a failed COMMIT acknowledgement.
    // The inventory layer confirms the durable result on another session.
    await this.#command(() => this.connection.commit());
    this.discard = false;
    return value;
  }
}

export type MySqlExecutor = Pick<Session, "query" | "execute">;

export class MySqlSessions {
  constructor(
    private readonly pool: Pool,
    private readonly acquireTimeoutMs: number,
    private readonly commandTimeoutMs: number,
  ) {}

  async #borrow(): Promise<PoolConnection> {
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    try {
      return await Promise.race([
        this.pool.getConnection().then(connection => {
          // mysql2 queues checkouts without cancellation. If capacity arrives
          // late, release it immediately and never run the expired operation.
          if (expired) connection.release();
          return connection;
        }),
        new Promise<never>((_, reject) => {
          timer = schedule(() => {
            expired = true;
            reject(codedError(503, "DATABASE_BUSY", "等待数据库连接超时"));
          }, this.acquireTimeoutMs);
        }),
      ]);
    } catch (error) {
      if (error instanceof Error && error.message === "Queue limit reached.") {
        throw codedError(503, "DATABASE_BUSY", "数据库连接队列已满");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async run<T>(operation: (session: Session) => Promise<T>): Promise<T> {
    const connection = await this.#borrow();
    const session = new Session(connection, this.commandTimeoutMs);
    try {
      return await operation(session);
    } finally {
      if (session.discard) connection.destroy();
      else connection.release();
    }
  }

  async transaction<T>(operation: (session: MySqlExecutor) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      let rolledBack = false;
      try {
        return await this.run(async session => {
          try {
            return await session.transaction(operation);
          } catch (error) {
            rolledBack = !session.discard;
            throw error;
          }
        });
      } catch (error) {
        if (!rolledBack || !retryable(error) || attempt >= MAX_ATTEMPTS) throw error;
        const retryInMs = 20 * attempt + Math.floor(Math.random() * 20);
        logger.warn("数据库写入遇到临时锁冲突，已回滚并准备重试", { attempt, retryInMs });
        await new Promise(resolve => setTimeout(resolve, retryInMs));
      }
    }
  }

  async withLock<T>(
    name: string, operation: (session: MySqlExecutor) => Promise<T> | T, options: LockOptions = {},
  ): Promise<T> {
    const lockName = `birdbox:${name}`;
    if (!name || lockName.length > 64) throw new Error("数据库锁名称长度不合法");
    const timeoutMs = positiveInteger(options.timeoutMs ?? 0, "数据库锁超时", { minimum: 0, maximum: 60_000 });
    const seconds = Math.ceil(timeoutMs / 1_000);
    return this.run(async session => {
      // GET_LOCK and RELEASE_LOCK are scoped to a physical connection.
      session.discard = true;
      const [rows] = await session.execute<LockRow[]>("SELECT GET_LOCK(?, ?) AS acquired",
        [lockName, seconds], this.commandTimeoutMs + seconds * 1_000);
      const result = rows[0]?.acquired;
      if (result === 0 || result === "0") {
        session.discard = false;
        throw codedError(409, "DEPLOYMENT_LOCKED", "另一个 Birdbox 部署正在进行");
      }
      if (Number(result) !== 1) throw codedError(503, "DATABASE_LOCK_FAILED", "数据库未能确认部署锁状态");
      try {
        return await operation(session);
      } finally {
        try {
          const [reply] = await session.execute<LockRow[]>("SELECT RELEASE_LOCK(?) AS released", [lockName]);
          session.discard = Number(reply[0]?.released) !== 1;
        } catch {
          // Preserve the operation result, even if the unlock reply was lost.
          session.discard = true;
        }
        if (session.discard) logger.warn("数据库解锁未确认，已丢弃连接");
      }
    });
  }
}
