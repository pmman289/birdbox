import type { WithDeploymentLock, WithNodeLock } from "./deployment-coordinator.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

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
import { deploySourcePolicyRules } from "./source-policy-deployment.js";

import {
  readDeploymentJournal, removedNodeIds,
  type ActiveDeploymentJournal,
  type DeploymentDirection,
  type DeploymentJournal,
  type DeploymentTarget,
} from "./deployment-journal.js";

export type { ActiveDeploymentJournal } from "./deployment-journal.js";

export interface DeploymentHooks {
  /** Resource scopes may include nodes whose files and system rules are unchanged. */
  onlyChanges?: boolean;
  /** Reinstalling a node must also restore unchanged managed Linux rules. */
  resync?: boolean;
  checkNode?(node: ManagedNode): Promise<void>;
  /** Related UI state to consume only if the inventory is committed. */
  prepareState?(): Promise<StateReplacement | undefined>;
  apply?(node: ManagedNode, inventory: Inventory): Promise<void>;
  rollback?(node: ManagedNode, inventory: Inventory): Promise<void>;
  waitForActive?: boolean;
  /** Preserve the original eBGP and node-deletion HTTP error contract. */
  applyFailureStatus?: 500 | 502;
}

interface DeploymentServiceOptions {
  database: StateDatabase;
  store: InventoryStore;
  withDeploymentLock: WithDeploymentLock;
  withNodeOperationLock?: WithNodeLock;
  withPreviewLock?: WithNodeLock;
  configForNode(inventory: Inventory, node: ManagedNode): NodeConfigBundle;
  emptyConfigForNode(node: ManagedNode): NodeConfigBundle;
  validationError(config: string, diagnostic: unknown, fallback: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): unknown;
  fail(status: number, message: string, code?: string): never;
  revokeAgent?(nodeId: string): Promise<void>;
}

const DEPLOYMENT_JOURNAL_KEY = "deployment_journal";
const EMPTY_DEPLOYMENT_JOURNAL: DeploymentJournal = Object.freeze({ version: 1, active: null });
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

// Keep transport keys local. The journal and deployment reports contain
// durable node IDs only. Replay derives keys from the same two node snapshots.
function planLockKeys(plan: ActiveDeploymentJournal): string[] {
  const targets = [...plan.forwardTargets, ...plan.rollbackTargets];
  return uniqueNodeIds(plan.lockedNodeIds ?? [], targets.map(({ node }) => node.id), targets.flatMap(({ node, config }) => sshFileLocks(node, config)));
}

function withOrderedLocks<Result>(lock: WithNodeLock | undefined, keys: string[], operation: () => Promise<Result>): Promise<Result> {
  if (!lock || !keys.length) return operation();
  const sorted = uniqueNodeIds(keys).sort();
  const acquire = (index: number): Promise<Result> => index < sorted.length
    ? lock(sorted[index]!, () => acquire(index + 1))
    : operation();
  return acquire(0);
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
  readonly #retryable = new WeakSet<Error>();

  constructor(options: DeploymentServiceOptions) {
    this.#options = options;
  }

  async initialize(): Promise<void> {
    await this.#options.database.createState(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL);
  }

  async readJournal(waitForWriter = false): Promise<DeploymentJournal> {
    const record = await this.#options.database.readState<unknown>(DEPLOYMENT_JOURNAL_KEY, { waitForWriter });
    return readDeploymentJournal(record?.value ?? EMPTY_DEPLOYMENT_JOURNAL);
  }

  async beginJournal(
    before: Inventory,
    after: Inventory,
    nodeIds: string[],
    fallbackNodes: ManagedNode[] = [],
    lockedNodeIds: string[] = nodeIds,
  ): Promise<ActiveDeploymentJournal> {
    const active = this.#plan(before, after, nodeIds, fallbackNodes, lockedNodeIds);
    await this.#persistJournal(active);
    return active;
  }

  #plan(before: Inventory, after: Inventory, nodeIds: string[], fallbackNodes: ManagedNode[] = [], lockedNodeIds: string[] = nodeIds): ActiveDeploymentJournal {
    const forwardTargets = this.#targets(after, nodeIds, [...before.nodes, ...fallbackNodes]);
    const rollbackTargets = this.#targets(before, nodeIds, [...after.nodes, ...fallbackNodes]);
    this.#markRemovedResources(forwardTargets, rollbackTargets);
    this.#markRemovedResources(rollbackTargets, forwardTargets);
    return {
      id: `deployment_${randomUUID()}`,
      direction: "forward",
      before,
      after,
      forwardTargets,
      rollbackTargets,
      lockedNodeIds: uniqueNodeIds(lockedNodeIds, nodeIds, removedNodeIds(before, after)).sort(),
    };
  }

  async #persistJournal(active: ActiveDeploymentJournal): Promise<number> {
    const { forwardTargets } = active;
    const { revision } = await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, (current) => {
      const journal = readDeploymentJournal(current);
      if (journal.active) this.#options.fail(503, "存在尚未完成的部署恢复任务，请等待恢复完成");
      return { value: { version: 1, active } };
    });
    logger.info("已创建部署恢复记录", { deploymentId: active.id, nodeCount: forwardTargets.length, nodeIds: forwardTargets.map((target) => target.node.id).join(",") });
    return revision;
  }

  async setJournalDirection(active: ActiveDeploymentJournal, direction: DeploymentDirection): Promise<void> {
    await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, (current) => {
      const journal = readDeploymentJournal(current);
      if (journal.active?.id !== active.id) throw new Error("部署恢复日志已被意外替换");
      return { value: { version: 1, active: { ...journal.active, direction } } };
    });
  }

  async clearJournal(active: ActiveDeploymentJournal): Promise<void> {
    await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, (current) => {
      const journal = readDeploymentJournal(current);
      if (journal.active?.id !== active.id) throw new Error("部署恢复日志已被意外替换");
      return { value: { version: 1, active: null } };
    });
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
        if (!isDeepStrictEqual(actual, desired) && !isDeepStrictEqual(actual, opposite)) {
          throw new Error("库存与未完成部署日志均不匹配；拒绝自动覆盖，请从备份恢复");
        }
        if (active.direction === "rollback") {
          const failures = await replayRollback(active);
          if (failures.size) {
            await this.#rememberPending(active, [...failures.keys()]);
            throw new Error([...failures].map(([id, message]) => `${id} 回滚失败，${message}`).join("。"));
          }
        } else if (!isDeepStrictEqual(actual, desired)) {
          await replayForward(active);
        }
        if (!isDeepStrictEqual(actual, desired)) await this.#options.store.replace(actual, desired);
        if (active.direction === "forward") await this.#revokeRemovedNodes(active);
        await this.clearJournal(active);
        this.#options.addEvent("warning", `已完成中断部署 ${active.id} 的${active.direction === "forward" ? "提交" : "回滚"}恢复`);
        logger.info("未完成部署恢复完成", { deploymentId: active.id, direction: active.direction });
      });
    }, { allowPendingJournal: true });
  }

  async #rememberPending(plan: ActiveDeploymentJournal, pending: string[]): Promise<void> {
    if (!pending.length || pending.length === (plan.pendingRollbackNodeIds ?? plan.rollbackTargets).length) return;
    try {
      await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, current => {
        const { active } = readDeploymentJournal(current);
        if (active?.id !== plan.id || active.direction !== "rollback") throw new Error("部署恢复日志已被替换");
        return { value: { version: 1, active: { ...active, pendingRollbackNodeIds: pending } } };
      });
    } catch (error) {
      // The original rollback journal is still safe to execute in full.
      logger.error("记录回滚进度失败", { deploymentId: plan.id, ...errorContext(error) });
    }
  }

  async runWithNodeLocks<Result>(nodeIds: string[], operation: () => Promise<Result>): Promise<Result> {
    return withOrderedLocks(this.#options.withNodeOperationLock, nodeIds, operation);
  }

  /** A preview writes the node's candidate files. It never owns the global commit lock. */
  preflight(
    node: ManagedNode, config: NodeConfigBundle, signal: AbortSignal | undefined, targets: SshTargets,
  ): Promise<NodeCommandResult> {
    const run = () => stageAndValidate(node, config, { signal });
    const lock = this.#options.withPreviewLock ?? this.#options.withNodeOperationLock;
    targets.check(node, config);
    return withOrderedLocks(lock, [node.id, ...sshFileLocks(node, config)], run);
  }

  async mutateAndApply<Result>(
    mutator: (draft: Inventory, current: Inventory) => Promise<Result> | Result,
    nodeIdsForDraft: string[] | ((result: Result, inventory: Inventory, current: Inventory) => string[]),
    hooks: DeploymentHooks = {},
  ): Promise<{ state: Inventory; result: Result; deployment: DeploymentReport }> {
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
    const plan = this.#plan(before, after, uniqueNodeIds(nodeIds));
    if (hooks.resync) plan.resync = true;
    const steps = deploymentSteps(plan, "forward", hooks.onlyChanges);
    const targets = new SshTargets(after, before);
    for (const step of steps) targets.check(step.node, step.config);
    const ids = steps.map(step => step.node.id);
    if (ids.length !== plan.forwardTargets.length) {
      const included = new Set(ids);
      plan.forwardTargets = plan.forwardTargets.filter(target => included.has(target.node.id));
      plan.rollbackTargets = plan.rollbackTargets.filter(target => included.has(target.node.id));
      plan.lockedNodeIds = uniqueNodeIds(ids, removedNodeIds(before, after)).sort();
    }
    const lockedIds = plan.lockedNodeIds ?? ids;
    const related = await hooks.prepareState?.();
    return this.runWithNodeLocks(planLockKeys(plan), async () => {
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
      let committing = false;
      let currentNode: NodeResult | undefined;
      try {
        for (const { node, config, bird } of steps) {
          if (!bird) continue;
          currentNode = results.get(node.id)!;
          currentNode.phase = "preflight";
          if (hooks.checkNode) await hooks.checkNode(node);
          const validation = await stageAndValidate(node, config, { deploymentId: plan.id });
          if (!validation.ok) {
            const diagnostic = validation.stderr || validation.stdout;
            const message = this.#options.validationError(config.main, diagnostic, `${node.name} 的 BIRD 语法检查失败`);
            throw new DeploymentValidationError(message, validation);
          }
          if (validation.rollbackPrepared) (plan.rollbackPreparedNodeIds ??= []).push(node.id);
          delete currentNode.phase;
          currentNode = undefined;
        }

        if (lockedIds.length) {
          // A crash during remote changes must restore the previous inventory.
          // Only the inventory CAS can authorize forward recovery.
          journalRevision = await this.#persistJournal({ ...plan, direction: "rollback" });
        }
        for (const step of steps) {
          const { node, config, bird, rules } = step;
          currentNode = results.get(node.id)!;
          currentNode.phase = "apply";
          const attempt: Attempt = { step, rulesStarted: false, hookStarted: false };
          attempted.push(attempt);
          if (bird) {
            const applied = await applyStagedConfig(node, config, { deploymentId: plan.id });
            if (!applied.ok) {
              currentNode.code = taskFailureCode(applied);
              if (applied.code === "APPLY_NOT_STARTED") attempted.pop();
              const message = applied.stderr || applied.stdout || `${node.name} 的 BIRD 配置应用失败`;
              this.#options.fail(hooks.applyFailureStatus ?? 502, message, currentNode.code ?? undefined);
            }
          }
          if (rules) {
            attempt.rulesStarted = true;
            await deploySourcePolicyRules(rules, "forward");
          }
          if (hooks.apply) {
            attempt.hookStarted = true;
            await hooks.apply(node, after);
          }
          currentNode.status = "success";
          delete currentNode.phase;
          currentNode = undefined;
        }

        committing = true;
        const changes: StateReplacement[] = [];
        if (journalRevision !== undefined) changes.push({
          key: DEPLOYMENT_JOURNAL_KEY,
          expectedRevision: journalRevision,
          value: { version: 1, active: plan } satisfies DeploymentJournal,
        });
        if (related) changes.push(related);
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
        return { state, deployment: report };
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error("部署失败", { cause });
        const code = errorCode(error);
        if (currentNode) {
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
            await this.#rememberPending(plan, pending);
          } else {
            try {
              await this.clearJournal(plan);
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
      try {
        const rollback = bird ? await rollbackNode(node, config, { deploymentId: plan.id }) : null;
        if (rollback && !rollback.ok) {
          result.code = taskFailureCode(rollback);
          failures.push(rollback.stderr || rollback.stdout || "节点回滚失败");
        }
      } catch (error) {
        result.code = errorCode(error);
        failures.push(error instanceof Error ? error.message : "节点回滚异常");
      }
      if (rules && rulesStarted) {
        try {
          await deploySourcePolicyRules(rules, "rollback");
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

  #targets(inventory: Inventory, nodeIds: string[], fallbackNodes: ManagedNode[]): DeploymentTarget[] {
    const fallbackById = new Map(fallbackNodes.map((node) => [node.id, node]));
    return uniqueNodeIds(nodeIds).map((nodeId) => {
      const inventoryNode = inventory.nodes.find((node) => node.id === nodeId);
      const node = inventoryNode ?? fallbackById.get(nodeId);
      if (!node) this.#options.fail(500, `部署日志无法解析节点 ${nodeId}`);
      return {
        node,
        config: inventoryNode ? this.#options.configForNode(inventory, inventoryNode) : this.#options.emptyConfigForNode(node),
      };
    });
  }

  #markRemovedResources(targets: DeploymentTarget[], previousTargets: DeploymentTarget[]): void {
    const previousByNode = new Map(previousTargets.map((target) => [target.node.id, target]));
    for (const target of targets) {
      const current = new Set(target.config.resources.map((resource) => resource.relativePath));
      target.config.removedResources = (previousByNode.get(target.node.id)?.config.resources ?? [])
        .map((resource) => resource.relativePath)
        .filter((relativePath) => !current.has(relativePath));
    }
  }
}
