import type { StateDatabase, StateReplacement } from "./database.js";
import {
  readDeploymentJournal, type ActiveDeploymentJournal, type DeploymentDirection, type DeploymentJournal,
} from "./deployment-journal.js";
import { fail } from "./errors.js";
import { errorContext, logger } from "./logger.js";

const KEY = "deployment_journal";
const EMPTY: DeploymentJournal = Object.freeze({ version: 1, active: null });

/** Only a paired inventory CAS can turn a live rollback journal forward.
 * The legacy direction setter remains available for v1 journal restoration. */
export class DeploymentRecords {
  constructor(private readonly database: StateDatabase) {}

  async initialize(): Promise<void> {
    await this.database.createState(KEY, EMPTY);
  }

  async read(waitForWriter: boolean): Promise<DeploymentJournal> {
    const record = await this.database.readState<unknown>(KEY, { waitForWriter });
    if (!record) throw new Error("部署恢复日志不存在，拒绝继续部署");
    return readDeploymentJournal(record.value);
  }

  async begin(active: ActiveDeploymentJournal): Promise<number> {
    const { revision } = await this.database.mutateState<DeploymentJournal, void>(KEY, EMPTY, current => {
      if (readDeploymentJournal(current).active) {
        fail(503, "存在尚未完成的部署恢复任务，请等待恢复完成", "DEPLOYMENT_RECOVERY_PENDING");
      }
      return { value: { version: 1, active } };
    });
    const ids = active.forwardTargets.map(target => target.node.id);
    logger.info("已创建部署恢复记录", { deploymentId: active.id, nodeCount: ids.length, nodeIds: ids.join(",") });
    return revision;
  }

  forward(plan: ActiveDeploymentJournal, expectedRevision: number): StateReplacement {
    return { key: KEY, expectedRevision, value: { version: 1, active: plan } satisfies DeploymentJournal };
  }

  async #change(id: string, update: (active: ActiveDeploymentJournal) => ActiveDeploymentJournal | null): Promise<void> {
    await this.database.mutateState<DeploymentJournal, void>(KEY, EMPTY, current => {
      const { active } = readDeploymentJournal(current);
      if (!active || active.id !== id) throw new Error("部署恢复日志已被意外替换");
      return { value: { version: 1, active: update(active) } };
    });
  }

  setLegacyDirection(id: string, direction: DeploymentDirection): Promise<void> {
    return this.#change(id, active => {
      if (active.beforeRevision !== undefined) throw new Error("新部署只能在库存事务中改变恢复方向");
      if (direction === "forward" && (active.pendingRollbackNodeIds || active.rulesNotStartedNodeIds)) throw new Error("节点仍待回滚，拒绝切换到提交方向");
      return { ...active, direction };
    });
  }

  async rememberUntouchedRules(plan: ActiveDeploymentJournal, nodeId: string): Promise<void> {
    try {
      await this.#change(plan.id, active => {
        if (active.direction !== "rollback") throw new Error("部署恢复日志方向已改变");
        return { ...active, rulesNotStartedNodeIds: [...new Set([...(active.rulesNotStartedNodeIds ?? []), nodeId])] };
      });
    } catch (error) {
      // A transactional Agent still knows that its local marker is untouched.
      // The in-memory rollback can proceed without touching any rules.
      logger.error("记录未执行的规则下发失败", { deploymentId: plan.id, nodeId, ...errorContext(error) });
    }
  }

  clear(plan: ActiveDeploymentJournal): Promise<void> {
    return this.#change(plan.id, active => {
      if (active.direction !== plan.direction) throw new Error("部署恢复日志方向已改变，拒绝清除");
      return null;
    });
  }

  async rememberPending(plan: ActiveDeploymentJournal, pending: string[]): Promise<void> {
    if (!pending.length || pending.length === (plan.pendingRollbackNodeIds ?? plan.rollbackTargets).length) return;
    try {
      await this.#change(plan.id, active => {
        if (active.direction !== "rollback") throw new Error("部署恢复日志方向已改变");
        return { ...active, pendingRollbackNodeIds: pending };
      });
    } catch (error) {
      // The original journal and write-ahead cursor are still safe to replay.
      logger.error("记录回滚进度失败", { deploymentId: plan.id, ...errorContext(error) });
    }
  }
}
