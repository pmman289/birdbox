import type { StateDatabase } from "./database.js";
import type { DeploymentRecoveryState } from "./deployment-recovery.js";
import { fail } from "./errors.js";

type Operation<Result> = () => Promise<Result> | Result;

interface LockOptions {
  allowPendingJournal?: boolean;
  waitForActive?: boolean;
  waitForNode?: string;
}

export type WithDeploymentLock = <Result>(operation: Operation<Result>, options?: LockOptions) => Promise<Result>;
export type WithNodeLock = <Result>(nodeId: string, operation: Operation<Result>) => Promise<Result>;

/** One inventory commit at a time. Candidate writes and runtime commands also own their node. */
export class DeploymentCoordinator {
  readonly #nodes = new Map<string, Promise<unknown>>();
  #active: Promise<unknown> | null = null;
  #stopping = false;
  recoveryState: DeploymentRecoveryState = "idle";
  onRecoveryNeeded?: () => void;

  constructor(
    private readonly database: StateDatabase,
    private readonly hasPendingJournal: () => Promise<boolean>,
  ) {}

  get locked(): boolean { return this.#active !== null || this.recoveryState !== "idle"; }
  get stopping(): boolean { return this.#stopping; }

  assertAvailable(allowPendingJournal = false): void {
    if (this.#stopping) fail(503, "服务正在关闭，暂不接受新的部署");
    if (!allowPendingJournal && this.recoveryState !== "idle") {
      fail(503, this.recoveryState === "failed"
        ? "未完成部署恢复失败，系统正在重试，恢复完成前暂不接受变更"
        : "存在尚未完成的部署恢复任务，恢复完成前暂不接受变更", "DEPLOYMENT_RECOVERY_PENDING");
    }
  }

  readonly withDeploymentLock: WithDeploymentLock = async (operation, options = {}) => {
    // Deletion can wait for a preview on its own node without blocking unrelated commits.
    for (;;) {
      this.assertAvailable(options.allowPendingJournal);
      const pending = (options.waitForActive && this.#active) || (options.waitForNode && this.#nodes.get(options.waitForNode));
      if (!pending) break;
      await Promise.allSettled([pending]);
    }
    if (this.#active) fail(409, "另一个部署正在进行");
    let needsRecovery = false;
    // Publish the writer gate before invoking a callback, even for an
    // immediately available in-memory or embedded database adapter.
    const work = Promise.resolve().then(() => this.database.withLock("deployment", async () => {
      if (!options.allowPendingJournal && await this.hasPendingJournal()) {
        needsRecovery = true;
        fail(503, "存在尚未完成的部署恢复任务，请等待恢复完成", "DEPLOYMENT_RECOVERY_PENDING");
      }
      return operation();
    })).catch(async error => {
      // Inspect after releasing the database lock, while the local writer gate
      // still excludes other commits. An unreachable database can hide a journal.
      if (!options.allowPendingJournal && this.onRecoveryNeeded && !needsRecovery) {
        needsRecovery = await this.hasPendingJournal().catch(() => true);
      }
      throw error;
    });
    this.#active = work;
    try {
      return await work;
    } finally {
      this.#active = null;
      if (needsRecovery && !this.#stopping) this.onRecoveryNeeded?.();
    }
  };

  readonly withNodeOperationLock: WithNodeLock = async (nodeId, operation) => {
    if (!nodeId || this.#nodes.has(nodeId)) fail(409, "该节点已有操作正在进行，请稍候", "TASK_BUSY");
    // Install ownership before calling any user code, even a synchronous callback.
    const work = Promise.resolve().then(operation);
    this.#nodes.set(nodeId, work);
    try {
      return await work;
    } finally {
      this.#nodes.delete(nodeId);
    }
  };

  /** For independent requests. A running deployment/recovery may finish during shutdown. */
  readonly withRuntimeLock: WithNodeLock = async (nodeId, operation) => {
    this.assertAvailable();
    return this.withNodeOperationLock(nodeId, operation);
  };

  async drain(): Promise<void> {
    this.#stopping = true;
    await Promise.allSettled([this.#active, ...this.#nodes.values()]);
  }
}
