import { isDeepStrictEqual } from "node:util";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { normalizeNode } from "./bird-normalize-common.js";
import { migrateInventory } from "./inventory-migrations.js";
import { revisionNumber } from "./state-contract.js";
import { configBundle, type NodeConfigBundle } from "./config-bundle.js";
import { optionalRecord } from "./errors.js";
import { uniqueNodeIds } from "./resource-impact.js";

export type DeploymentDirection = "forward" | "rollback";

export interface DeploymentTarget {
  node: ManagedNode;
  config: NodeConfigBundle;
}

export interface ActiveDeploymentJournal {
  id: string;
  direction: DeploymentDirection;
  /** Live transactions bind the direction to an exact inventory revision. */
  beforeRevision?: number;
  /** Starting revision of the small write-ahead cursor for unmarked RPCs. */
  rollbackCursorRevision?: number;
  before: Inventory;
  after: Inventory;
  forwardTargets: DeploymentTarget[];
  rollbackTargets: DeploymentTarget[];
  /** The forward stage confirmed a deployment-specific rollback marker. */
  rollbackPreparedNodeIds?: string[];
  /** Rules on these nodes have a separate checkpoint keyed by this ID. */
  ruleTransactionNodeIds?: string[];
  /** The Agent explicitly confirmed that its rule mutation never started. */
  rulesNotStartedNodeIds?: string[];
  /** Persist successful rollbacks by retaining only unresolved node IDs here. */
  pendingRollbackNodeIds?: string[];
  resync?: true;
  /** Single-node, inventory-preserving repair on a stopped Include instance. */
  offlineRepair?: true;
  lockedNodeIds?: string[];
}

export interface DeploymentJournal {
  version: 1;
  active: ActiveDeploymentJournal | null;
}

/** A forced removal only needs a node lock and credential cleanup, never a remote target. */
export function removedNodeIds(before: Inventory, after: Inventory): string[] {
  const kept = new Set(after.nodes.map(node => node.id));
  return before.nodes.filter(node => !kept.has(node.id)).map(node => node.id);
}

function readTargets(value: unknown, desired: Inventory, fallback: Inventory): DeploymentTarget[] {
  if (!Array.isArray(value)) throw new Error("部署恢复日志缺少节点目标");
  const nodes = new Map([...fallback.nodes, ...desired.nodes].map(node => [node.id, node]));
  const seen = new Set<string>();
  return value.map(item => {
    const target = optionalRecord(item);
    const node = normalizeNode(target.node);
    const expected = nodes.get(node.id);
    if (seen.has(node.id) || !expected || !isDeepStrictEqual(expected, node)) {
      throw new Error("部署恢复日志节点目标重复或与库存不符");
    }
    seen.add(node.id);
    return { node, config: configBundle(target.config) };
  });
}

/** A journal may only remove files that belonged to the opposite bundle.
 * Legacy main-only records have neither resources nor a removal list. */
function checkResourceOwnership(targets: DeploymentTarget[], opposite: DeploymentTarget[]): void {
  const previous = new Map(opposite.map(target => [target.node.id, target.config.resources]));
  for (const { node, config } of targets) {
    if (!config.removedResources?.length) continue;
    const owned = new Set(previous.get(node.id)?.map(resource => resource.relativePath));
    if (config.removedResources.some(path => !owned.has(path))) {
      throw new Error("部署恢复日志包含未受管的删除目标");
    }
  }
}

/** Decode both directions completely before any recovery command can be issued. */
export function readDeploymentJournal(value: unknown): DeploymentJournal {
  const input = optionalRecord(value);
  if (input.version !== 1 || !Object.hasOwn(input, "active")) throw new Error("部署恢复日志格式不兼容");
  if (input.active === null) return { version: 1, active: null };
  const active = optionalRecord(input.active);
  if (typeof active.id !== "string" || !active.id.trim() || (active.direction !== "forward" && active.direction !== "rollback")) {
    throw new Error("部署恢复日志内容不合法");
  }
  // A deployment may itself repair dependencies inherited from an older inventory.
  const before = migrateInventory(active.before);
  const after = migrateInventory(active.after, false);
  const beforeRevision = active.beforeRevision === undefined ? undefined : revisionNumber(active.beforeRevision, true);
  const rollbackCursorRevision = active.rollbackCursorRevision === undefined ? undefined : revisionNumber(active.rollbackCursorRevision);
  if (rollbackCursorRevision !== undefined && (active.direction !== "rollback" || beforeRevision === undefined)) {
    throw new Error("部署恢复日志的回滚进度不合法");
  }
  const forwardTargets = readTargets(active.forwardTargets, after, before);
  const rollbackTargets = readTargets(active.rollbackTargets, before, after);
  const ids = new Set(forwardTargets.map(item => item.node.id));
  if (ids.size !== rollbackTargets.length || rollbackTargets.some(item => !ids.has(item.node.id))) {
    throw new Error("部署恢复日志的提交与回滚节点不匹配");
  }
  checkResourceOwnership(forwardTargets, rollbackTargets);
  checkResourceOwnership(rollbackTargets, forwardTargets);
  if (active.resync !== undefined && active.resync !== true) throw new Error("部署恢复日志的重新同步标记不合法");
  const checkedSubset = (value: unknown): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((id: unknown) => typeof id === "string" && ids.has(id))
      || new Set(value).size !== value.length) throw new Error("部署恢复日志包含无效的备份或回滚节点");
    return value;
  };
  const prepared = checkedSubset(active.rollbackPreparedNodeIds);
  if (active.offlineRepair !== undefined && (active.offlineRepair !== true || active.resync !== undefined
    || !beforeRevision || prepared?.length !== 1 || ids.size !== 1 || !isDeepStrictEqual(before, after)
    || !isDeepStrictEqual(forwardTargets, rollbackTargets) || forwardTargets[0]?.node.deploymentMode !== "include"
    || active.ruleTransactionNodeIds !== undefined || active.rulesNotStartedNodeIds !== undefined)) {
    throw new Error("部署恢复日志的离线修复范围不合法");
  }
  const transactions = checkedSubset(active.ruleTransactionNodeIds);
  const untouched = checkedSubset(active.rulesNotStartedNodeIds);
  if (untouched && active.direction !== "rollback") throw new Error("部署恢复日志中的未执行规则标记不合法");
  const pending = checkedSubset(active.pendingRollbackNodeIds);
  if (pending && (!pending.length || active.direction !== "rollback")) throw new Error("部署恢复日志的重试节点不合法");
  const locks = active.lockedNodeIds ?? [];
  const known = new Set([...before.nodes, ...after.nodes].map(node => node.id));
  if (!Array.isArray(locks) || new Set(locks).size !== locks.length || !locks.every((id: unknown) => typeof id === "string" && known.has(id))) {
    throw new Error("部署恢复日志节点锁不合法");
  }
  return {
    version: 1,
    active: {
      id: active.id, direction: active.direction, before, after,
      ...(beforeRevision !== undefined && { beforeRevision }),
      ...(rollbackCursorRevision !== undefined && { rollbackCursorRevision }),
      ...(prepared !== undefined && { rollbackPreparedNodeIds: prepared }),
      ...(transactions !== undefined && { ruleTransactionNodeIds: transactions }),
      ...(untouched !== undefined && { rulesNotStartedNodeIds: untouched }),
      ...(pending !== undefined && { pendingRollbackNodeIds: pending }),
      ...(active.resync === true && { resync: true }),
      ...(active.offlineRepair === true && { offlineRepair: true }),
      forwardTargets, rollbackTargets, lockedNodeIds: uniqueNodeIds(locks, [...ids], removedNodeIds(before, after)).sort(),
    },
  };
}
