import { isDeepStrictEqual } from "node:util";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import { resourceSingleNodeId } from "../packages/contracts/src/resource-scope.js";
import type { MutationResult } from "./application-contracts.js";
import type { DeploymentService } from "./deployment-service.js";
import { fail, type PublicError } from "./errors.js";
import { resolveIrrAsSet } from "./irr-as-set.js";
import { isDueForIrrSync, type DynamicDefine } from "./irr-scheduler.js";
import { errorContext, logger } from "./logger.js";
import { assertInventoryRevision } from "./preview-cache.js";
import { resourceNodeIds } from "./resource-impact.js";
import { redactDiagnostic } from "./secret-redaction.js";
import type { InventoryStore } from "./store.js";

interface Options {
  store: InventoryStore;
  deploymentService: DeploymentService;
  addEvent(level: string, message: string, nodeId?: string | null): unknown;
  getEvents(): unknown[];
}

function findSnapshot(inventory: Inventory, previous: DynamicDefine): DynamicDefine {
  const current = inventory.defines.find(item => item.id === previous.id);
  if (!current || current.type === "expression" || current.entrySource.kind !== "irr-as-set"
    || previous.type !== current.type || previous.enabled !== current.enabled
    || !isDeepStrictEqual(previous.nodeIds, current.nodeIds) || !isDeepStrictEqual(previous.entrySource, current.entrySource)) {
    fail(409, "AS-SET 来源、地址族或节点范围在同步期间已被修改，请重新同步", "STATE_CONFLICT");
  }
  if (!isDeepStrictEqual(previous.sync, current.sync) || !isDeepStrictEqual(previous.entries, current.entries)) {
    fail(409, "AS-SET 已刷新，已丢弃旧同步结果", "STATE_CONFLICT");
  }
  return current as DynamicDefine;
}

/** Manual and scheduled refreshes share work on the same snapshot. The
 * external lookup runs entirely outside the deployment and node locks. */
export function createIrrSync(options: Options, resolve = resolveIrrAsSet) {
  const { store, deploymentService, addEvent, getEvents } = options;
  const running = new Map<string, { revision: number | null; work: Promise<MutationResult> }>();

  async function recordFailure(define: DynamicDefine, error: unknown, deploying: boolean): Promise<void> {
    const info = error as PublicError | null;
    // A conflict must not advance the winning revision. Unknown commits and
    // recovery failures are resolved exclusively by the deployment journal.
    if (info?.status === 409 || info?.code === "IRR_BUSY" || info?.code === "COMMIT_OUTCOME_UNKNOWN" || info?.deployment?.applied) return;
    const message = redactDiagnostic(error instanceof Error ? error.message : "AS-SET 同步失败").slice(0, 2048);
    try {
      await deploymentService.mutateAndApply(draft => {
        const current = findSnapshot(draft, define);
        const failedAt = new Date();
        const interval = current.entrySource.refreshIntervalSeconds;
        const retrySeconds = deploying ? Math.min(interval, 900) : interval;
        current.sync = {
          ...current.sync,
          status: "error", lastAttemptAt: failedAt.toISOString(),
          nextRefreshAt: new Date(failedAt.getTime() + retrySeconds * 1000).toISOString(),
          error: (deploying ? "部署失败：" + message : message).slice(0, 2048),
        };
      }, []);
      addEvent("error", `AS-SET Define ${define.name} ${deploying ? "部署" : "同步"}失败，保留上一版前缀。${message}`, resourceSingleNodeId(define));
    } catch (stateError) {
      logger.error("AS-SET 同步失败状态写入失败", errorContext(stateError));
    }
  }

  async function refresh(define: DynamicDefine, signal?: AbortSignal): Promise<MutationResult> {
    let deploying = false;
    try {
      signal?.throwIfAborted();
      const resolved = await resolve({ family: define.type === "cidr4" ? 4 : 6, ...define.entrySource }, undefined, signal);
      signal?.throwIfAborted();
      const now = new Date();
      deploying = true;
      const changed = !isDeepStrictEqual(define.entries, resolved.entries);
      const { state, result: resource, deployment } = await deploymentService.mutateAndApply(draft => {
        const current = findSnapshot(draft, define);
        current.entries = resolved.entries;
        current.sync = {
          status: "ready", lastAttemptAt: now.toISOString(), lastSuccessAt: now.toISOString(),
          nextRefreshAt: new Date(now.getTime() + current.entrySource.refreshIntervalSeconds * 1000).toISOString(),
          error: null, contentHash: resolved.contentHash,
        };
        return current;
      }, (current, inventory) => changed ? resourceNodeIds(inventory, current) : [], { onlyChanges: true });
      if (changed) addEvent("success", `AS-SET Define ${resource.name} 已更新为 ${resolved.entries.length} 条前缀`, resourceSingleNodeId(resource));
      return { status: 200, payload: { resource, inventory: state, inventoryRevision: store.revisionOf(state), deployment, changed, events: getEvents() } };
    } catch (error) {
      if (deploying || !signal?.aborted) await recordFailure(define, error, deploying);
      throw error;
    }
  }

  async function shareRefresh(define: DynamicDefine, revision: number | null, signal?: AbortSignal): Promise<MutationResult> {
    const { id } = define;
    const active = running.get(id);
    if (active) {
      if (active.revision !== revision) fail(409, "该 Define 正在同步，请稍后重试", "TASK_BUSY");
      return active.work;
    }
    const work = refresh(define, signal);
    running.set(id, { revision, work });
    try { return await work; }
    finally { running.delete(id); }
  }

  async function syncIrrDefine(id: string, body: Record<string, unknown> = {}): Promise<MutationResult> {
    const state = await store.read();
    const revision = assertInventoryRevision(body, store.revisionOf(state), "Define");
    const define = state.defines.find(item => item.id === id);
    if (!define || define.type === "expression") fail(404, "CIDR Define 不存在");
    if (define.entrySource.kind !== "irr-as-set") fail(409, "该 Define 不是 AS-SET 自动来源");
    return shareRefresh(define as DynamicDefine, revision);
  }

  async function syncScheduledIrrDefine(id: string, now: number, signal: AbortSignal): Promise<void> {
    // A manual refresh, disable or deletion may have completed while another
    // Define was being expanded. Use the latest state for the due check.
    if (signal.aborted || running.has(id)) return;
    const state = await store.read();
    const define = state.defines.find(item => item.id === id);
    if (!isDueForIrrSync(define, now) || signal.aborted || running.has(id)) return;
    logger.info("开始同步 AS-SET Define", { defineId: id });
    await shareRefresh(define, store.revisionOf(state), signal);
    logger.info("AS-SET Define 同步完成", { defineId: id });
  }

  return { syncIrrDefine, syncScheduledIrrDefine };
}
