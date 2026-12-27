import type { AgentBatchUpgradeItem, AgentBatchUpgradeJob } from "../packages/contracts/src/api.js";
import { MAX_PREVIOUS_BATCHES, upgradeItem, upgradeJob } from "../packages/contracts/src/agent-upgrades.js";
import type { StateDatabase } from "./database.js";
import { fail } from "./errors.js";
import { logger } from "./logger.js";

const KEY = "agent_upgrade_status";
const storageProblem = "无法核实控制器保存的升级记录，已暂停新升级。请检查存储和实际运行版本后重启控制器。";

export interface UpgradeHistory {
  version: 1;
  batch: AgentBatchUpgradeJob | null;
  previous?: AgentBatchUpgradeJob[];
  single: AgentBatchUpgradeItem | null;
}

export function activeUpgrade(item?: AgentBatchUpgradeItem | null): boolean {
  return item?.status === "running" || item?.status === "verifying";
}

// Keep a recovery summary only. Never retain an RPC request, download URL,
// token, Agent diagnostics, or unbounded program output in the state document.
function summary(item: AgentBatchUpgradeItem): AgentBatchUpgradeItem {
  const { nodeId, status, targetVersion, runningVersion, startedAt, finishedAt, verifyUntil, error, result } = item;
  return {
    nodeId, status, targetVersion, runningVersion, startedAt, finishedAt, verifyUntil, error,
    ...(item.skipKind ? { skipKind: item.skipKind } : {}),
    ...(result ? { result: {
      nodeId, targetVersion, taskId: result.taskId, stage: result.stage, ok: result.ok, stdout: "", stderr: "",
    } } : {}),
  };
}

export function batchSummary(batch: AgentBatchUpgradeJob): AgentBatchUpgradeJob {
  return {
    id: batch.id, status: batch.status, targetVersion: batch.targetVersion, currentNodeId: batch.currentNodeId,
    createdAt: batch.createdAt, startedAt: batch.startedAt, finishedAt: batch.finishedAt, items: batch.items.map(summary),
  };
}

function snapshot(single: UpgradeHistory["single"], batch: UpgradeHistory["batch"], previous?: AgentBatchUpgradeJob[]): UpgradeHistory {
  return {
    version: 1, single: single ? summary(single) : null,
    batch: batch ? batchSummary(batch) : null,
    ...(previous?.length ? { previous: previous.map(batchSummary) } : {}),
  };
}

function valid(value: UpgradeHistory): boolean {
  if (!value || value.version !== 1 || (value.batch !== null && !upgradeJob(value.batch))) return false;
  if (value.previous !== undefined && (!Array.isArray(value.previous) || value.previous.length > MAX_PREVIOUS_BATCHES
    || value.previous.some(job => !upgradeJob(job) || job.status !== "completed")
    || new Set([value.batch?.id, ...value.previous.map(job => job.id)]).size !== value.previous.length + 1)) return false;
  if (value.single !== null && (!upgradeItem(value.single) || ["pending", "skipped"].includes(value.single.status))) return false;
  return !(activeUpgrade(value.single) && value.batch?.status === "running");
}

/** One bounded document, written on transitions only. A failed or conflicting
 * write must stop subsequent downloads instead of overwriting unknown state. */
export class UpgradeHistoryStore {
  #revision = 1;
  #writes = Promise.resolve(true);
  warning?: string;

  constructor(private readonly database: StateDatabase) {}

  async load(): Promise<UpgradeHistory> {
    try {
      const record = await this.database.readState<UpgradeHistory>(KEY, { waitForWriter: true });
      if (record) {
        if (!valid(record.value)) throw new Error();
        this.#revision = record.revision;
        return snapshot(record.value.single, record.value.batch, record.value.previous);
      }
    } catch { this.#block(); }
    return snapshot(null, null);
  }

  save(single: UpgradeHistory["single"], batch: UpgradeHistory["batch"], previous?: AgentBatchUpgradeJob[]): Promise<boolean> {
    const value = snapshot(single, batch, previous);
    this.#writes = this.#writes.then(async ok => {
      if (!ok || this.warning) return false;
      if (!valid(value)) throw new Error();
      const record = await this.database.mutateState(KEY, snapshot(null, null), (current, revision) => {
        if (revision !== this.#revision || !valid(current)) throw new Error();
        return { value };
      });
      this.#revision = record.revision;
      return true;
    }).catch(() => this.#block());
    return this.#writes;
  }

  async checkpoint() {
    await this.#writes;
    this.assertAvailable();
  }

  assertAvailable() {
    if (this.warning) fail(503, this.warning, "AGENT_UPGRADE_STATE_UNAVAILABLE");
  }

  #block(): false {
    this.warning = storageProblem;
    logger.error(storageProblem);
    return false;
  }
}
