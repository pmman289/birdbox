import { isDeepStrictEqual } from "node:util";
import type { StateDatabase, StateRecord, StateChange } from "./database.js";
import { logger } from "./logger.js";

/** MySQL JSON does not persist undefined object properties. Object order is
 * insignificant, while array order (routes and filters) is significant. */
export function sameStoredValue(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));
}

/** Keep a lost ACK distinct from an explicit conflict. A transaction claiming
 * success must have advanced each exact row once, including the journal ID. */
export async function replaceAndConfirm<Value>(
  database: StateDatabase, key: string, revision: number, value: Value, ...companions: StateChange[]
): Promise<StateRecord<Value>> {
  try {
    return await database.replaceState(key, revision, value, ...companions);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "STATE_CONFLICT") throw error;
    try {
      const record = await database.readState<Value>(key, { waitForWriter: true });
      if (!record || (record.revision !== revision && record.revision !== revision + 1)) {
        throw new Error("提交后库存版本异常");
      }
      if (record.revision === revision + 1) {
        if (!sameStoredValue(record.value, value)) throw new Error("提交后库存内容不同");
        for (const change of companions) {
          const paired = await database.readState(change.key, { waitForWriter: true });
          if (change.checkOnly) {
            if (paired?.revision !== change.expectedRevision) throw new Error("提交后依赖版本不匹配");
            continue;
          }
          if (paired?.revision !== change.expectedRevision + 1 || !sameStoredValue(paired.value, change.value)) {
            throw new Error("提交后关联状态不匹配");
          }
        }
        logger.warn("写入响应丢失，已核对库存和关联记录", { revision: record.revision, companions: companions.length });
        return { value, revision: record.revision };
      }
    } catch (confirmationError) {
      throw Object.assign(new Error("暂时无法确认库存是否已提交，请等待恢复后核对配置", {
        cause: new AggregateError([error, confirmationError]),
      }), { status: 503, code: "COMMIT_OUTCOME_UNKNOWN" });
    }
    // The row is still at the expected revision after a locking read.
    throw error;
  }
}
