import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { DeploymentReport } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import {
  applyStagedConfig,
  normalizeNode,
  rollbackNode,
  stageAndValidate,
  validateInventory,
} from "./bird.js";
import type { StateDatabase } from "./database.js";
import { uniqueNodeIds } from "./resource-impact.js";
import type { InventoryStore } from "./store.js";
import type { NodeConfigBundle } from "./config-bundle.js";
import { errorContext, logger } from "./logger.js";
import { recoverSourcePolicyRules } from "./source-policy-deployment.js";

type UnknownRecord = Record<string, unknown>;
type DeploymentDirection = "forward" | "rollback";

interface DeploymentTarget {
  node: ManagedNode;
  config: NodeConfigBundle;
}

export interface DeploymentHooks {
  apply?(node: ManagedNode, inventory: Inventory): Promise<void>;
  rollback?(node: ManagedNode, inventory: Inventory): Promise<void>;
  /** Optional node-lock ownership persisted with the recovery journal. */
  lockedNodeIds?(): string[];
}

export interface ActiveDeploymentJournal {
  id: string;
  direction: DeploymentDirection;
  before: Inventory;
  after: Inventory;
  forwardTargets: DeploymentTarget[];
  rollbackTargets: DeploymentTarget[];
  /** Node-level write ownership held for the full deployment. */
  lockedNodeIds?: string[];
}

interface DeploymentJournal {
  version: 1;
  active: ActiveDeploymentJournal | null;
}

interface DeploymentServiceOptions {
  database: StateDatabase;
  store: InventoryStore;
  withDeploymentLock<Result>(
    operation: () => Promise<Result> | Result,
    options?: { allowPendingJournal?: boolean; waitForActive?: boolean },
  ): Promise<Result>;
  withNodeOperationLock?<Result>(nodeId: string, operation: () => Promise<Result> | Result): Promise<Result>;
  configForNode(inventory: Inventory, node: ManagedNode): NodeConfigBundle;
  emptyConfigForNode(node: ManagedNode): NodeConfigBundle;
  findNode(inventory: Inventory, nodeId: string): ManagedNode;
  validationError(config: string, diagnostic: unknown, fallback: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): unknown;
  fail(status: number, message: string): never;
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

function nodeFailure(
  fail: (status: number, message: string, code?: string) => never,
  status: number,
  message: string,
  nodeId: string,
  code: string | null,
  phase: "preflight" | "apply" | "rollback",
): never {
  fail(status, message, code ?? undefined);
  throw Object.assign(new Error(message), { status, code: code ?? undefined, nodeId, phase });
}

export class DeploymentService {
  readonly #options: DeploymentServiceOptions;

  constructor(options: DeploymentServiceOptions) {
    this.#options = options;
  }

  async initialize(): Promise<void> {
    await this.#options.database.createState(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL);
  }

  async readJournal(): Promise<DeploymentJournal> {
    const record = await this.#options.database.readState<unknown>(DEPLOYMENT_JOURNAL_KEY);
    return this.#validateJournal(record?.value ?? EMPTY_DEPLOYMENT_JOURNAL);
  }

  async beginJournal(
    before: Inventory,
    after: Inventory,
    nodeIds: string[],
    fallbackNodes: ManagedNode[] = [],
    lockedNodeIds: string[] = nodeIds,
  ): Promise<ActiveDeploymentJournal> {
    const forwardTargets = this.#targets(after, nodeIds, fallbackNodes);
    const rollbackTargets = this.#targets(before, nodeIds, fallbackNodes);
    this.#markRemovedResources(forwardTargets, rollbackTargets);
    this.#markRemovedResources(rollbackTargets, forwardTargets);
    const active: ActiveDeploymentJournal = {
      id: `deployment_${randomUUID()}`,
      direction: "forward",
      before,
      after,
      forwardTargets,
      rollbackTargets,
      lockedNodeIds: uniqueNodeIds(lockedNodeIds),
    };
    await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, (current) => {
      const journal = this.#validateJournal(current);
      if (journal.active) this.#options.fail(503, "存在尚未完成的部署恢复任务，请重启服务完成恢复");
      return { value: { version: 1, active } };
    });
    logger.info("已创建部署恢复记录", { deploymentId: active.id, nodeCount: forwardTargets.length, nodeIds: forwardTargets.map((target) => target.node.id).join(",") });
    return active;
  }

  async setJournalDirection(active: ActiveDeploymentJournal, direction: DeploymentDirection): Promise<void> {
    await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, (current) => {
      const journal = this.#validateJournal(current);
      if (journal.active?.id !== active.id) throw new Error("部署恢复日志已被意外替换");
      return { value: { version: 1, active: { ...journal.active, direction } } };
    });
  }

  async clearJournal(active: ActiveDeploymentJournal): Promise<void> {
    await this.#options.database.mutateState<DeploymentJournal, void>(DEPLOYMENT_JOURNAL_KEY, EMPTY_DEPLOYMENT_JOURNAL, (current) => {
      const journal = this.#validateJournal(current);
      if (journal.active?.id !== active.id) throw new Error("部署恢复日志已被意外替换");
      return { value: { version: 1, active: null } };
    });
  }

  async recover(): Promise<void> {
    return this.#options.withDeploymentLock(async () => {
      const journal = await this.readJournal();
      const active = journal.active;
      if (!active) return;
      const recover = async (): Promise<void> => {
      logger.warn("开始恢复未完成部署", { deploymentId: active.id, direction: active.direction });
      const actual = await this.#options.store.read();
      const desired = active.direction === "forward" ? active.after : active.before;
      const opposite = active.direction === "forward" ? active.before : active.after;
      if (!isDeepStrictEqual(actual, desired) && !isDeepStrictEqual(actual, opposite)) {
        throw new Error("库存与未完成部署日志均不匹配；拒绝自动覆盖，请从备份恢复");
      }
      const needsRemoteReplay = active.direction === "rollback" || !isDeepStrictEqual(actual, desired);
      if (needsRemoteReplay) {
        const targets = active.direction === "forward" ? active.forwardTargets : active.rollbackTargets;
        for (const target of targets) {
          const validation = await stageAndValidate(target.node, target.config);
          if (!validation.ok) throw new Error(validation.stderr || validation.stdout || `${target.node.name} 的恢复配置检查失败`);
        }
        for (const target of targets) {
          const applied = await applyStagedConfig(target.node, target.config);
          if (!applied.ok) throw new Error(applied.stderr || applied.stdout || `${target.node.name} 的恢复配置应用失败`);
        }
      }
      const recoveryTargets = active.direction === "forward" ? active.forwardTargets : active.rollbackTargets;
      for (const target of recoveryTargets) await recoverSourcePolicyRules(target.node, desired, opposite);
      if (!isDeepStrictEqual(actual, desired)) await this.#options.store.replace(actual, desired);
      await this.clearJournal(active);
      this.#options.addEvent("warning", `已完成中断部署 ${active.id} 的${active.direction === "forward" ? "提交" : "回滚"}恢复`);
      logger.info("未完成部署恢复完成", { deploymentId: active.id, direction: active.direction });
      };
      await this.#withNodeLocks(active.lockedNodeIds ?? [], recover);
    }, { allowPendingJournal: true });
  }

  async #withNodeLocks<Result>(nodeIds: string[], operation: () => Promise<Result>): Promise<Result> {
    const withLock = this.#options.withNodeOperationLock;
    const unique = uniqueNodeIds(nodeIds);
    if (!withLock || !unique.length) return operation();
    // Locks are sorted to avoid two multi-node deployments acquiring nodes in
    // opposite order. A conflict is explicit; the caller keeps its draft.
    const acquire = (index: number): Promise<Result> => {
      if (index >= unique.length) return operation();
      return withLock(unique[index]!, () => acquire(index + 1));
    };
    return acquire(0);
  }

  async runWithNodeLocks<Result>(nodeIds: string[], operation: () => Promise<Result>): Promise<Result> {
    return this.#withNodeLocks(nodeIds, operation);
  }

  async mutateAndApply<Result>(
    mutator: (draft: Inventory) => Promise<Result> | Result,
    nodeIdsForDraft: string[] | ((result: Result, inventory: Inventory) => string[]),
    hooks: DeploymentHooks = {},
  ): Promise<{ state: Inventory; result: Result; deployment: DeploymentReport }> {
    return this.#options.withDeploymentLock(async () => {
      for (let attempt = 0; attempt < INVENTORY_COMMIT_RETRIES; attempt += 1) {
        const attemptedNodes: ManagedNode[] = [];
        let committed = false;
        let journal: ActiveDeploymentJournal | null = null;
        let current: Inventory | null = null;
        let deploymentNodes: ManagedNode[] = [];
        const nodeResults = new Map<string, NonNullable<DeploymentReport["nodeResults"]>[number]>();
        let failedNodeId: string | null = null;
        let rollbackAttempted = false, rollbackSucceeded = true;
        let transactionId: string | undefined;
        try {
          logger.info("开始部署变更", { attempt: attempt + 1, maxAttempts: INVENTORY_COMMIT_RETRIES });
          current = await this.#options.store.read();
          const draft = structuredClone(current);
          const mutation = await mutator(draft);
          const inventory = validateInventory(draft);
          const nodeIds = uniqueNodeIds(typeof nodeIdsForDraft === "function" ? nodeIdsForDraft(mutation, inventory) : nodeIdsForDraft);
          const nodes = nodeIds.map((nodeId) => this.#options.findNode(inventory, nodeId));
          deploymentNodes = nodes;
          for (const node of nodes) nodeResults.set(node.id, { nodeId: node.id, status: "not_attempted", error: null });
          logger.info("开始检查部署候选配置", { nodeCount: nodes.length, nodeIds: nodeIds.join(",") });

          for (const node of nodes) {
            failedNodeId = node.id;
            const config = this.#options.configForNode(inventory, node);
            let validation;
            try {
              validation = await stageAndValidate(node, config);
            } catch (error) {
              nodeResults.set(node.id, {
                nodeId: node.id,
                status: "failed",
                phase: "preflight",
                code: (error as { code?: string }).code ?? null,
                error: error instanceof Error ? error.message : String(error),
              });
              throw error;
            }
            if (!validation.ok) {
              const code = taskFailureCode(validation);
              nodeResults.set(node.id, { nodeId: node.id, status: "failed", phase: "preflight", code, error: validation.stderr || validation.stdout || "节点预检失败" });
              nodeFailure(this.#options.fail, 422, this.#options.validationError(config.main, validation.stderr || validation.stdout, `${node.name} 的 BIRD 语法检查失败`), node.id, code, "preflight");
            }
          }
          failedNodeId = null;
          if (nodes.length) journal = await this.beginJournal(current, inventory, nodeIds, nodes, hooks.lockedNodeIds?.() ?? nodeIds);
          transactionId = journal?.id;
          for (const node of nodes) {
            failedNodeId = node.id;
            attemptedNodes.push(node);
            const target = journal?.forwardTargets.find((item) => item.node.id === node.id);
            let applied;
            try {
              applied = await applyStagedConfig(node, target?.config ?? this.#options.configForNode(inventory, node));
            } catch (error) {
              nodeResults.set(node.id, {
                nodeId: node.id,
                status: "unknown",
                phase: "apply",
                code: (error as { code?: string }).code ?? null,
                error: error instanceof Error ? error.message : String(error),
              });
              throw error;
            }
            if (!applied.ok) {
              const code = taskFailureCode(applied);
              nodeResults.set(node.id, { nodeId: node.id, status: "failed", phase: "apply", code, error: applied.stderr || applied.stdout || "配置应用失败" });
              nodeFailure(this.#options.fail, 502, applied.stderr || applied.stdout || `${node.name} 的 BIRD 配置应用失败`, node.id, code, "apply");
            }
            logger.info("节点配置已应用", { nodeId: node.id, nodeName: node.name });
            if (hooks.apply) await hooks.apply(node, inventory);
            nodeResults.set(node.id, { nodeId: node.id, status: "success", error: null });
          }
          failedNodeId = null;
          const state = await this.#options.store.replace(current, inventory);
          committed = true;
          transactionId = journal?.id ?? `deployment_${randomUUID()}`;
          if (journal) {
            await this.clearJournal(journal);
            journal = null;
          }
          logger.info("部署变更已提交", { nodeCount: nodes.length, nodeIds: nodeIds.join(",") });
          return { state, result: mutation, deployment: this.#report(inventory, nodeIds, transactionId) };
        } catch (error) {
          const failureMessage = error instanceof Error ? error.message : "部署失败";
          if (failedNodeId) {
            const previous = nodeResults.get(failedNodeId);
            nodeResults.set(failedNodeId, {
              nodeId: failedNodeId,
              status: previous?.status ?? "failed",
              phase: previous?.phase,
              code: previous?.code ?? (error as { code?: string | number }).code ?? null,
              error: failureMessage,
            });
          }
          const code = (error as Partial<{ code: unknown }>).code;
          const retryableConflict = code === "STATE_CONFLICT" && attempt + 1 < INVENTORY_COMMIT_RETRIES;
          const failureContext = { ...errorContext(error), attemptedNodeIds: attemptedNodes.map((node) => node.id).join(","), attempt: attempt + 1 };
          if (retryableConflict) logger.warn("部署提交检测到库存 revision 冲突，准备回滚并重试", failureContext);
          else logger.error("部署变更失败", failureContext);
          if (!committed) {
            let journalMarkedForRollback = false;
            if (journal) {
              try {
                await this.setJournalDirection(journal, "rollback");
                journalMarkedForRollback = true;
              } catch (journalError) {
                logger.error("部署回滚标记失败", { ...errorContext(journalError) });
              }
            }
            for (const node of attemptedNodes.reverse()) {
              rollbackAttempted = true;
              const target = journal?.forwardTargets.find((item) => item.node.id === node.id);
              const rollback = await rollbackNode(node, target?.config ?? { main: "", resources: [] });
              if (!rollback.ok) {
                rollbackSucceeded = false;
                nodeResults.set(node.id, { nodeId: node.id, status: "unknown", phase: "rollback", code: taskFailureCode(rollback), error: rollback.stderr || rollback.stdout || "节点回滚失败，需检查恢复日志" });
                this.#options.addEvent("error", `${node.name} 回滚失败：${rollback.stderr || rollback.stdout}`, node.id);
              }
              else {
                const rootCode = node.id === failedNodeId
                  ? (nodeResults.get(node.id)?.code ?? taskFailureCode({ stderr: failureMessage }))
                  : null;
                nodeResults.set(node.id, { nodeId: node.id, status: "rolled_back", phase: "rollback", code: rootCode, error: node.id === failedNodeId ? failureMessage : null });
                logger.info("节点配置已回滚", { nodeId: node.id, nodeName: node.name });
              }
              if (hooks.rollback) {
                try {
                  await hooks.rollback(node, current!);
                } catch (hookError) {
                  rollbackSucceeded = false;
                  nodeResults.set(node.id, { nodeId: node.id, status: "unknown", error: hookError instanceof Error ? hookError.message : "系统规则回滚失败" });
                  this.#options.addEvent("error", `${node.name} 系统规则回滚失败：${hookError instanceof Error ? hookError.message : String(hookError)}`, node.id);
                }
              }
            }
            if (journal && journalMarkedForRollback && rollbackSucceeded) {
              try {
                await this.clearJournal(journal);
                journal = null;
              } catch (journalError) {
                logger.error("部署恢复记录清理失败", { ...errorContext(journalError) });
              }
            }
            if (code === "STATE_CONFLICT" && rollbackSucceeded && journal === null && attempt + 1 < INVENTORY_COMMIT_RETRIES) {
              logger.warn("库存 revision 在部署期间变化，已回滚远端并重试", { attempt: attempt + 1, nextAttempt: attempt + 2 });
              await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
              continue;
            }
          }
          if (error && typeof error === "object" && deploymentNodes.length) Object.assign(error, { deployment: {
            applied: committed, transactionId, nodeIds: deploymentNodes.map(node => node.id),
            nodes: deploymentNodes.map(node => ({ id: node.id, name: node.name })), nodeResults: [...nodeResults.values()], sessions: [],
            rollback: { attempted: rollbackAttempted, succeeded: rollbackSucceeded, error: rollbackSucceeded ? null : "存在未知结果，请检查节点及部署恢复日志" },
          } satisfies DeploymentReport });
          throw error;
        }
      }
      throw new Error("部署重试次数超限");
    });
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

  #validateJournal(value: unknown): DeploymentJournal {
    const input = value && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : null;
    if (!input || input.version !== 1 || !Object.hasOwn(input, "active")) throw new Error("部署恢复日志格式不兼容");
    if (input.active === null) return { version: 1, active: null };
    const active = input.active && typeof input.active === "object" && !Array.isArray(input.active)
      ? input.active as UnknownRecord
      : null;
    if (!active || typeof active.id !== "string" || (active.direction !== "forward" && active.direction !== "rollback")) {
      throw new Error("部署恢复日志内容不合法");
    }
    const before = validateInventory(active.before);
    const after = validateInventory(active.after);
    const normalizeTargets = (targets: unknown): DeploymentTarget[] => {
      if (!Array.isArray(targets)) throw new Error("部署恢复日志缺少节点目标");
      const seen = new Set<string>();
      return targets.map((targetValue) => {
        const target = targetValue && typeof targetValue === "object" && !Array.isArray(targetValue)
          ? targetValue as UnknownRecord
          : null;
        const node = normalizeNode(target?.node);
        const configValue = target?.config;
        const config = typeof configValue === "string"
          ? { main: configValue, resources: [] }
          : configValue && typeof configValue === "object" && !Array.isArray(configValue)
            ? configValue as unknown as NodeConfigBundle
            : null;
        if (seen.has(node.id) || !config || typeof config.main !== "string" || !Array.isArray(config.resources)
          || config.resources.some((resource) => !resource || typeof resource.relativePath !== "string" || typeof resource.content !== "string")) {
          throw new Error("部署恢复日志节点目标不合法");
        }
        config.removedResources = Array.isArray(config.removedResources) && config.removedResources.every((item) => typeof item === "string")
          ? config.removedResources : [];
        seen.add(node.id);
        return { node, config };
      });
    };
    return {
      version: 1,
      active: {
        id: active.id,
        direction: active.direction,
        before,
        after,
        forwardTargets: normalizeTargets(active.forwardTargets),
        rollbackTargets: normalizeTargets(active.rollbackTargets),
        lockedNodeIds: Array.isArray(active.lockedNodeIds) ? active.lockedNodeIds.filter((id): id is string => typeof id === "string") : undefined,
      },
    };
  }

  #report(inventory: Inventory, nodeIds: string[], transactionId = `deployment_${randomUUID()}`): DeploymentReport {
    const ids = uniqueNodeIds(nodeIds);
    return {
      applied: true,
      transactionId,
      nodeIds: ids,
      nodes: inventory.nodes.filter((node) => ids.includes(node.id)).map((node) => ({ id: node.id, name: node.name })),
      nodeResults: ids.map((nodeId) => ({ nodeId, status: "success" as const, error: null })),
      rollback: { attempted: false, succeeded: true, error: null },
      sessions: inventory.sessions
        .filter((session) => ids.includes(session.nodeId))
        .map((session) => ({ id: session.id, nodeId: session.nodeId, protocolName: session.protocolName })),
    };
  }
}
