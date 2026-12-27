import type { WithDeploymentLock, WithNodeLock } from "./deployment-coordinator.js";
import { deploymentPlan, planLockKeys, withOrderedLocks, type DeploymentRenderer } from "./deployment-plan.js";
import { DeploymentRecords } from "./deployment-records.js";
import { sameStoredValue } from "./state-confirmation.js";
import { prepareDeploymentProgress, rollbackScope } from "./deployment-progress.js";

import type { NodeCommandResult } from "./node-executor.js";
import type { DeploymentReport } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import {
  applyStagedConfig,
  rollbackNode,
  stageAndValidate,
  validateInventory,
} from "./bird.js";
import type { StateDatabase, StateReplacement } from "./database.js";
import { uniqueNodeIds } from "./resource-impact.js";
import type { InventoryStore } from "./store.js";
import type { NodeConfigBundle } from "./config-bundle.js";
import { SshTargets, sshFileLocks } from "./ssh-targets.js";
import { errorContext, logger } from "./logger.js";
import { deploymentSteps, replayForward, replayRollback, type DeploymentStep } from "./deployment-replay.js";
import { deploySourcePolicyRules, planRuleTransaction, RulesNotStarted } from "./source-policy-deployment.js";
import type { PendingPolicyTask } from "./source-policy-history.js";
import type { PolicyReview } from "./source-policy-tasks.js";

import {
  removedNodeIds,
  type ActiveDeploymentJournal,
  type DeploymentDirection,
  type DeploymentJournal,
} from "./deployment-journal.js";

export type { ActiveDeploymentJournal } from "./deployment-journal.js";

export interface DeploymentHooks {
  /** Resource scopes may include nodes whose files and system rules are unchanged. */
  onlyChanges?: boolean;
  /** Reinstalling a node must also restore unchanged managed Linux rules. */
  resync?: boolean;
  offlineRepair?: boolean;
  /** A whole-file SSH migration can only roll back the Agent's fragment. */
  requireRollbackMarker?: boolean;
  /** Recheck short-lived approval after acquiring every affected node. */
  assertReady?(): void;
  checkNode?(node: ManagedNode): Promise<void>;
  /** Related UI state to consume only if the inventory is committed. */
  prepareState?(): Promise<StateReplacement | StateReplacement[] | undefined>;
  /** A no-op save can still require an older manual cleanup plan. */
  policyReview?: PolicyReview;
  apply?(node: ManagedNode, inventory: Inventory): Promise<void>;
  rollback?(node: ManagedNode, inventory: Inventory): Promise<void>;
  waitForActive?: boolean;
  /** Preserve the original eBGP and node-deletion HTTP error contract. */
  applyFailureStatus?: 500 | 502;
}

interface DeploymentServiceOptions extends DeploymentRenderer {
  database: StateDatabase;
  store: InventoryStore;
  withDeploymentLock: WithDeploymentLock;
  withNodeOperationLock?: WithNodeLock;
  withPreviewLock?: WithNodeLock;
  validationError(config: string, diagnostic: unknown, fallback: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): unknown;
  revokeAgent?(nodeId: string): Promise<void>;
}

const INVENTORY_COMMIT_RETRIES = 3;

function taskFailureCode(result: { code?: string | number; stderr?: string; stdout?: string }): string | null {
  const code = result.code === undefined ? null : String(result.code);
  if (code === "AGENT_TIMEOUT" || code === "TIMEOUT") return "AGENT_TIMEOUT";
  if (code === "AGENT_OFFLINE") return "AGENT_OFFLINE";
  if (code === "TASK_BUSY" || code === "TASK_QUEUE_FULL") return code;
  if (code === "TASK_CANCELLED" || code === "TASK_EXPIRED") return code;
  const text = `${result.stderr ?? ""} ${result.stdout ?? ""}`;
  if (/timed? ?out|超时/i.test(text)) return "AGENT_TIMEOUT";
  return code;
}

type NodeResult = NonNullable<DeploymentReport["nodeResults"]>[number];

interface Attempt {
  step: DeploymentStep;
  rulesStarted: boolean;
  hookStarted: boolean;
}

function errorCode(cause: unknown): string | null {
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? String(code) : null;
}

export class DeploymentValidationError extends Error {
  readonly status = 422;
  readonly code?: string;
  constructor(message: string, readonly validation: NodeCommandResult) {
    super(message);
    this.code = taskFailureCode(validation) ?? undefined;
  }
}

export class DeploymentService {
  readonly #options: DeploymentServiceOptions;
  readonly #records: DeploymentRecords;
  readonly #retryable = new WeakSet<Error>();

  constructor(options: DeploymentServiceOptions) {
    this.#options = options;
    this.#records = new DeploymentRecords(options.database);
  }

  initialize(): Promise<void> {
    return this.#records.initialize();
  }

  readJournal(waitForWriter = false): Promise<DeploymentJournal> {
    return this.#records.read(waitForWriter);
  }

  async beginJournal(
    before: Inventory,
    after: Inventory,
    nodeIds: string[],
    fallbackNodes: ManagedNode[] = [],
    lockedNodeIds: string[] = nodeIds,
  ): Promise<ActiveDeploymentJournal> {
    const active = deploymentPlan(this.#options, before, after, nodeIds, fallbackNodes, lockedNodeIds);
    await this.#records.begin(active);
    return active;
  }

  setJournalDirection(active: ActiveDeploymentJournal, direction: DeploymentDirection): Promise<void> {
    return this.#records.setLegacyDirection(active.id, direction);
  }

  clearJournal(active: ActiveDeploymentJournal): Promise<void> {
    return this.#records.clear(active);
  }

  async recover(): Promise<void> {
    return this.#options.withDeploymentLock(async () => {
      const journal = await this.readJournal(true);
      const active = journal.active;
      if (!active) return;
      await this.runWithNodeLocks(planLockKeys(active), async () => {
        logger.warn("开始恢复未完成部署", { deploymentId: active.id, direction: active.direction });
        const actual = await this.#options.store.read();
        const desired = active.direction === "forward" ? active.after : active.before;
        const opposite = active.direction === "forward" ? active.before : active.after;
        const matches = sameStoredValue(actual, desired);
        if (active.beforeRevision !== undefined) {
          // A live CAS commits inventory and journal direction atomically. An
          // unexpected revision, even with identical contents, is not ours.
          const expected = active.beforeRevision + Number(active.direction === "forward");
          if (this.#options.store.revisionOf(actual) !== expected || !matches) {
            this.#options.fail(503, "库存版本与未完成部署日志不匹配，拒绝自动覆盖", "DEPLOYMENT_RECOVERY_CONFLICT");
          }
        } else if (!matches && !sameStoredValue(actual, opposite)) {
          throw new Error("库存与未完成部署日志均不匹配；拒绝自动覆盖，请从备份恢复");
        }
        // Legacy journals can still require an inventory write. Capture the
        // same manual cleanup history before replay as for a live commit.
        const pending = !matches && (actual.nodes.some(node => node.transport !== "agent")
          || desired.nodes.some(node => node.transport !== "agent"))
          ? await this.#options.store.sourcePolicyTasks.prepare(actual, desired, this.#options.store.revisionOf(actual))
          : undefined;
        if (active.direction === "rollback") {
          const scope = await rollbackScope(this.#options.database, active);
          const failures = await replayRollback(active, scope);
          if (failures.size) {
            await this.#records.rememberPending(active, [...failures.keys()]);
            throw new Error([...failures].map(([id, message]) => `${id} 回滚失败，${message}`).join("。"));
          }
        } else if (!matches) {
          await replayForward(active);
        }
        if (!matches) await this.#options.store.replace(actual, desired, ...(pending?.change ? [pending.change] : []));
        if (active.direction === "forward") await this.#revokeRemovedNodes(active);
        await this.clearJournal(active);
        this.#options.addEvent("warning", `已完成中断部署 ${active.id} 的${active.direction === "forward" ? "提交" : "回滚"}恢复`);
        logger.info("未完成部署恢复完成", { deploymentId: active.id, direction: active.direction });
      });
    }, { allowPendingJournal: true });
  }

  async runWithNodeLocks<Result>(nodeIds: string[], operation: () => Promise<Result>): Promise<Result> {
    return withOrderedLocks(this.#options.withNodeOperationLock, nodeIds, operation);
  }

  /** A preview writes the node's candidate files. It never owns the global commit lock. */
  preflight(
    node: ManagedNode, config: NodeConfigBundle, signal: AbortSignal | undefined, targets: SshTargets, offlineRepair = false,
  ): Promise<NodeCommandResult> {
    const run = () => stageAndValidate(node, config, { signal, offlineRepair });
    const lock = this.#options.withPreviewLock ?? this.#options.withNodeOperationLock;
    targets.check(node, config);
    return withOrderedLocks(lock, [node.id, ...sshFileLocks(node, config)], run);
  }

  async mutateAndApply<Result>(
    mutator: (draft: Inventory, current: Inventory) => Promise<Result> | Result,
    nodeIdsForDraft: string[] | ((result: Result, inventory: Inventory, current: Inventory) => string[]),
    hooks: DeploymentHooks = {},
  ): Promise<{ state: Inventory; result: Result; deployment: DeploymentReport; policyTasks?: PendingPolicyTask[] }> {
    return this.#options.withDeploymentLock(async () => {
      for (let attempt = 1; ; attempt++) {
        const current = await this.#options.store.read();
        const draft = structuredClone(current);
        const result = await mutator(draft, current);
        const inventory = validateInventory(draft);
        const ids = typeof nodeIdsForDraft === "function" ? nodeIdsForDraft(result, inventory, current) : nodeIdsForDraft;
        try {
          const applied = await this.applyPrepared(current, inventory, ids, hooks);
          return { ...applied, result };
        } catch (error) {
          // Only a failed CAS followed by a complete rollback is retryable.
          // A stale reviewed draft or an unknown remote outcome is terminal.
          if (attempt >= INVENTORY_COMMIT_RETRIES || !(error instanceof Error && this.#retryable.has(error))) throw error;
          logger.warn("库存 revision 在部署期间变化，已回滚远端并重试", { attempt });
          await new Promise(resolve => setTimeout(resolve, 25 * attempt));
        }
      }
    }, { waitForActive: hooks.waitForActive });
  }

  /** The caller already owns the inventory commit lock and has validated the draft. */
  async applyPrepared(before: Inventory, after: Inventory, nodeIds: string[], hooks: DeploymentHooks = {}) {
    const plan = deploymentPlan(this.#options, before, after, nodeIds);
    if (hooks.resync) plan.resync = true;
    if (hooks.offlineRepair) {
      if (hooks.resync || !sameStoredValue(before, after) || plan.forwardTargets.length !== 1 || plan.forwardTargets[0]?.node.deploymentMode !== "include") {
        this.#options.fail(409, "离线修复只能覆盖一个 Include 实例的当前配置", "BIRD_REPAIR_SCOPE");
      }
      plan.offlineRepair = true;
    }
    const steps = deploymentSteps(plan, "forward", hooks.onlyChanges);
    const targets = new SshTargets(after, before);
    for (const step of steps) {
      targets.check(step.node, step.config);
      if (step.rules && planRuleTransaction(step.rules)) (plan.ruleTransactionNodeIds ??= []).push(step.node.id);
    }
    const ids = steps.map(step => step.node.id);
    if (ids.length !== plan.forwardTargets.length) {
      const included = new Set(ids);
      plan.forwardTargets = plan.forwardTargets.filter(target => included.has(target.node.id));
      plan.rollbackTargets = plan.rollbackTargets.filter(target => included.has(target.node.id));
      plan.lockedNodeIds = uniqueNodeIds(ids, removedNodeIds(before, after)).sort();
    }
    const lockedIds = plan.lockedNodeIds ?? ids;
    // Do not even stage files if this snapshot was not read from our store.
    if (lockedIds.length) {
      const revision = this.#options.store.revisionOf(before);
      if (revision === null) this.#options.fail(409, "无法确认部署前库存版本，请重新预检", "STATE_CONFLICT");
      plan.beforeRevision = revision;
    }
    const related = await hooks.prepareState?.();
    // A node edit, retirement or SSH promotion can also change who owns
    // manual rules. Reserve their history before any remote side effects.
    const manual = before.nodes.some(node => node.transport !== "agent") || after.nodes.some(node => node.transport !== "agent");
    const policyTasks = manual || hooks.policyReview ? await this.#options.store.sourcePolicyTasks.prepare(
      before, after, this.#options.store.revisionOf(before), hooks.policyReview,
    ) : undefined;
    // A newly onboarded Agent can inherit no remote changes at all. Keep
    // ownership of its credential until the inventory CAS has completed,
    // without fabricating a remote target or an unnecessary recovery log.
    const addedIds = removedNodeIds(after, before);
    return this.runWithNodeLocks([...planLockKeys(plan), ...addedIds], async () => {
      hooks.assertReady?.();
      const report: DeploymentReport = {
        applied: false,
        transactionId: plan.id,
        nodeIds: ids,
        nodes: plan.forwardTargets.map(({ node }) => ({ id: node.id, name: node.name })),
        sessions: [],
        nodeResults: ids.map(nodeId => ({ nodeId, status: "not_attempted", error: null })),
        rollback: { attempted: false, succeeded: true, error: null },
      };
      const results = new Map(report.nodeResults!.map(item => [item.nodeId, item]));
      const attempted: Attempt[] = [];
      let journalRevision: number | undefined;
      let progress: Awaited<ReturnType<typeof prepareDeploymentProgress>>;
      let committing = false;
      let currentNode: NodeResult | undefined;
      try {
        for (const { node, config, bird } of steps) {
          if (!bird) continue;
          currentNode = results.get(node.id)!;
          currentNode.phase = "preflight";
          if (hooks.checkNode) await hooks.checkNode(node);
          const validation = await stageAndValidate(node, config, { deploymentId: plan.id, offlineRepair: plan.offlineRepair });
          if (!validation.ok) {
            const diagnostic = validation.stderr || validation.stdout;
            const message = this.#options.validationError(config.main, diagnostic, `${node.name} 的 BIRD 语法检查失败`);
            throw new DeploymentValidationError(message, validation);
          }
          if (plan.offlineRepair && !validation.rollbackPrepared) {
            this.#options.fail(409, "离线修复未取得原文件备份凭据，请检查节点能力", "AGENT_ROLLBACK_REQUIRED");
          }
          if (hooks.requireRollbackMarker && !validation.rollbackPrepared) {
            this.#options.fail(409, "整文件 SSH 迁移需要支持事务回滚的 Agent，请先升级 Agent", "AGENT_ROLLBACK_REQUIRED");
          }
          if (validation.rollbackPrepared) (plan.rollbackPreparedNodeIds ??= []).push(node.id);
          currentNode.preflight = "passed";
          delete currentNode.phase;
          currentNode = undefined;
        }

        if (lockedIds.length) {
          // A crash during remote changes must restore the previous inventory.
          // Only the inventory CAS can authorize forward recovery.
          progress = await prepareDeploymentProgress(this.#options.database, plan);
          journalRevision = await this.#records.begin({
            ...plan, direction: "rollback",
            ...(progress && { rollbackCursorRevision: progress.revision }),
          });
        }
        for (const step of steps) {
          const { node, config, bird, rules } = step;
          currentNode = results.get(node.id)!;
          currentNode.phase = "apply";
          const attempt: Attempt = { step, rulesStarted: false, hookStarted: false };
          await progress?.mark(node.id);
          attempted.push(attempt);
          currentNode.write = "attempted";
          if (bird) {
            const applied = await applyStagedConfig(node, config, { deploymentId: plan.id, offlineRepair: plan.offlineRepair });
            if (!applied.ok) {
              currentNode.code = taskFailureCode(applied);
              if (applied.code === "APPLY_NOT_STARTED") {
                attempted.pop();
                currentNode.write = "not_started";
              }
              const message = applied.stderr || applied.stdout || `${node.name} 的 BIRD 配置应用失败`;
              this.#options.fail(hooks.applyFailureStatus ?? 502, message, currentNode.code ?? undefined);
            }
          }
          if (rules) {
            attempt.rulesStarted = true;
            try {
              await deploySourcePolicyRules(rules, "forward", plan);
            } catch (error) {
              if (error instanceof RulesNotStarted) {
                attempt.rulesStarted = false;
                await this.#records.rememberUntouchedRules(plan, node.id);
                if (!bird) {
                  attempted.pop();
                  currentNode.write = "not_started";
                }
              }
              throw error;
            }
          }
          if (hooks.apply) {
            attempt.hookStarted = true;
            await hooks.apply(node, after);
          }
          currentNode.status = "success";
          currentNode.write = "confirmed";
          delete currentNode.phase;
          currentNode = undefined;
        }

        committing = true;
        const changes: StateReplacement[] = [];
        if (journalRevision !== undefined) changes.push(this.#records.forward(plan, journalRevision));
        if (related) changes.push(...(Array.isArray(related) ? related : [related]));
        if (policyTasks?.change) changes.push(policyTasks.change);
        const state = await this.#options.store.replace(before, after, ...changes);
        report.applied = true;
        report.sessions = after.sessions
          .filter(session => results.has(session.nodeId))
          .map(({ id, nodeId, protocolName }) => ({ id, nodeId, protocolName }));
        if (journalRevision !== undefined) {
          await this.#revokeRemovedNodes(plan);
          await this.clearJournal(plan);
        }
        logger.info("部署变更已提交", { deploymentId: plan.id, nodeCount: ids.length, nodeIds: ids.join(",") });
        return { state, deployment: report, ...(policyTasks && { policyTasks: policyTasks.tasks }) };
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error("部署失败", { cause });
        const code = errorCode(error);
        if (currentNode) {
          if (currentNode.phase === "preflight") currentNode.preflight = "failed";
          currentNode.status = "failed";
          currentNode.error = error.message;
          currentNode.code ??= code ?? taskFailureCode({ stderr: error.message });
        }
        if (report.applied) {
          logger.error("部署已提交，收尾失败", { deploymentId: plan.id, ...errorContext(error) });
          throw Object.assign(new Error("配置已提交，系统正在重试部署收尾，请勿重复提交", { cause: error }), {
            status: 503, code: "DEPLOYMENT_CLEANUP_PENDING", deployment: report,
          });
        }
        logger.error("部署变更失败", { deploymentId: plan.id, ...errorContext(error) });
        if (committing && code === "COMMIT_OUTCOME_UNKNOWN") {
          // The durable journal and inventory share a commit. Recovery can
          // resolve the outcome even if the controller lost both responses.
          for (const result of results.values()) {
            result.status = "unknown";
            result.code = code;
            result.error = error.message;
          }
        } else if (journalRevision !== undefined) {
          report.rollback = await this.#rollback(plan, attempted, results, hooks);
          if (!report.rollback.succeeded) {
            const pending = [...results.values()].filter(result => result.status === "unknown").map(result => result.nodeId);
            await this.#records.rememberPending(plan, pending);
          } else {
            try {
              await this.clearJournal({ ...plan, direction: "rollback" });
              journalRevision = undefined;
            } catch (journalError) {
              logger.error("部署恢复记录清理失败", errorContext(journalError));
            }
          }
        }
        if (committing && journalRevision === undefined && code === "STATE_CONFLICT") this.#retryable.add(error);
        if (lockedIds.length) Object.assign(error, { deployment: report });
        throw error;
      }
    });
  }

  async #rollback(
    plan: ActiveDeploymentJournal,
    attempted: Attempt[],
    results: Map<string, NodeResult>,
    hooks: DeploymentHooks,
  ): Promise<NonNullable<DeploymentReport["rollback"]>> {
    let succeeded = true;
    for (const { step, rulesStarted, hookStarted } of attempted.reverse()) {
      const { node, config, bird, rules } = step;
      const result = results.get(node.id)!;
      const failures: string[] = [];
      result.phase = "rollback";
      if (bird) result.configRollback = "unknown";
      try {
        const rollback = bird ? await rollbackNode(node, config, { deploymentId: plan.id, offlineRepair: plan.offlineRepair }) : null;
        if (rollback?.ok) result.configRollback = "confirmed";
        if (rollback && !rollback.ok) {
          result.code = taskFailureCode(rollback);
          failures.push(rollback.stderr || rollback.stdout || "节点回滚失败");
        }
      } catch (error) {
        result.code = errorCode(error);
        failures.push(error instanceof Error ? error.message : "节点回滚异常");
      }
      if (rules && rulesStarted) {
        result.rulesRollback = "unknown";
        try {
          await deploySourcePolicyRules(rules, "rollback", plan);
          result.rulesRollback = "confirmed";
        } catch (error) {
          result.code = errorCode(error);
          failures.push(error instanceof Error ? error.message : "系统规则回滚失败");
        }
      }
      if (hooks.rollback && hookStarted) {
        try {
          await hooks.rollback(node, plan.before);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : "系统规则回滚失败");
        }
      }
      if (failures.length) {
        succeeded = false;
        result.status = "unknown";
        result.error = [result.error, ...failures].filter(Boolean).join("；");
        this.#options.addEvent("error", `${node.name} 回滚失败：${failures.join("；")}`, node.id);
      } else {
        result.status = "rolled_back";
        logger.info("节点配置已回滚", { deploymentId: plan.id, nodeId: node.id });
      }
    }
    return { attempted: attempted.length > 0, succeeded, error: succeeded ? null : "存在未知结果，请检查节点及部署恢复日志" };
  }

  async #revokeRemovedNodes(plan: ActiveDeploymentJournal): Promise<void> {
    if (!this.#options.revokeAgent) return;
    for (const nodeId of removedNodeIds(plan.before, plan.after)) await this.#options.revokeAgent(nodeId);
  }
}
