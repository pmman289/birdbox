import type { CidrDefine, Inventory, PolicyDefine } from "../packages/contracts/src/inventory.js";
import { errorContext, logger } from "./logger.js";

export type DynamicDefine = CidrDefine & { entrySource: Extract<CidrDefine["entrySource"], { kind: "irr-as-set" }> };

export function isDueForIrrSync(define: PolicyDefine | undefined, now: number): define is DynamicDefine {
  if (!define?.enabled || define.type === "expression" || define.entrySource.kind !== "irr-as-set") return false;
  const due = define.sync.nextRefreshAt ? Date.parse(define.sync.nextRefreshAt) : 0;
  return !Number.isFinite(due) || due <= now;
}

interface ScheduleOptions {
  intervalMs: number;
  available(): boolean;
  read(): Promise<Inventory>;
  sync(id: string, now: number, signal: AbortSignal): Promise<void>;
}

/** A slow registry must not start overlapping scans or queue work behind
 * recovery. Shutdown cancels outstanding lookups and drains any active write. */
export function startIrrScheduler({ intervalMs, available, read, sync }: ScheduleOptions) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError("IRR 调度周期必须是正整数毫秒数");
  }
  const controller = new AbortController();
  const { signal } = controller;
  let active: Promise<void> | null = null;

  async function scan(): Promise<void> {
    const { defines } = await read();
    const now = Date.now();
    for (const define of defines) {
      if (signal.aborted || !available()) return;
      if (!isDueForIrrSync(define, now)) continue;
      try {
        await sync(define.id, now, signal);
      } catch (error) {
        if (!signal.aborted) logger.error("AS-SET Define 同步失败", { defineId: define.id, ...errorContext(error) });
      }
    }
  }

  function run(): Promise<void> {
    if (active) return active;
    if (signal.aborted) return Promise.resolve();
    try {
      if (!available()) return Promise.resolve();
    } catch (error) {
      logger.error("AS-SET 调度状态检查失败，等待下一个周期", errorContext(error));
      return Promise.resolve();
    }
    active = scan().catch(error => {
      if (!signal.aborted) logger.error("AS-SET 调度读取库存失败，等待下一个周期", errorContext(error));
    }).finally(() => { active = null; });
    return active;
  }

  const timer = setInterval(run, intervalMs);
  timer.unref();
  void run();
  return {
    run,
    async stop() {
      clearInterval(timer);
      controller.abort();
      await active;
    },
  };
}
