import { randomUUID } from "node:crypto";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { NodeConfigBundle } from "./config-bundle.js";
import type { WithNodeLock } from "./deployment-coordinator.js";
import { removedNodeIds, type ActiveDeploymentJournal, type DeploymentTarget } from "./deployment-journal.js";
import { uniqueNodeIds } from "./resource-impact.js";
import { sshFileLocks } from "./ssh-targets.js";

export interface DeploymentRenderer {
  configForNode(inventory: Inventory, node: ManagedNode): NodeConfigBundle;
  emptyConfigForNode(node: ManagedNode): NodeConfigBundle;
  fail(status: number, message: string, code?: string): never;
}

/** Render both directions before touching any router. A deleted node still
 * needs an empty forward candidate, a newly added node an empty predecessor. */
export function deploymentPlan(
  renderer: DeploymentRenderer, before: Inventory, after: Inventory, nodeIds: string[],
  fallbackNodes: ManagedNode[] = [], lockedNodeIds: string[] = nodeIds,
): ActiveDeploymentJournal {
  const ids = uniqueNodeIds(nodeIds);
  const old = new Map(before.nodes.map(node => [node.id, node]));
  const next = new Map(after.nodes.map(node => [node.id, node]));
  const fallback = new Map(fallbackNodes.map(node => [node.id, node]));

  function target(inventory: Inventory, node: ManagedNode | undefined, alternate?: ManagedNode): DeploymentTarget {
    if (node) return { node, config: { ...renderer.configForNode(inventory, node) } };
    if (!alternate) renderer.fail(500, "部署日志无法解析节点");
    return { node: alternate, config: { ...renderer.emptyConfigForNode(alternate) } };
  }

  function markRemoved(config: NodeConfigBundle, previous: NodeConfigBundle) {
    const files = new Set(config.resources.map(resource => resource.relativePath));
    config.removedResources = previous.resources.map(resource => resource.relativePath).filter(name => !files.has(name));
  }

  const forwardTargets: DeploymentTarget[] = [];
  const rollbackTargets: DeploymentTarget[] = [];
  for (const id of ids) {
    const forward = target(after, next.get(id), old.get(id) ?? fallback.get(id));
    const rollback = target(before, old.get(id), next.get(id) ?? fallback.get(id));
    markRemoved(forward.config, rollback.config);
    markRemoved(rollback.config, forward.config);
    forwardTargets.push(forward);
    rollbackTargets.push(rollback);
  }
  return {
    id: `deployment_${randomUUID()}`, direction: "forward",
    before, after, forwardTargets, rollbackTargets,
    lockedNodeIds: uniqueNodeIds(lockedNodeIds, ids, removedNodeIds(before, after)).sort(),
  };
}

// Transport paths stay process-local. Recovery derives the same lock set
// from the two durable node snapshots, including removed IRR files.
export function planLockKeys(plan: ActiveDeploymentJournal): string[] {
  const targets = [...plan.forwardTargets, ...plan.rollbackTargets];
  return uniqueNodeIds(plan.lockedNodeIds ?? [], targets.map(({ node }) => node.id), targets.flatMap(({ node, config }) => sshFileLocks(node, config)));
}

export function withOrderedLocks<Result>(lock: WithNodeLock | undefined, keys: string[], operation: () => Promise<Result>): Promise<Result> {
  if (!lock || !keys.length) return operation();
  const sorted = uniqueNodeIds(keys).sort();
  const acquire = (index: number): Promise<Result> => index < sorted.length
    ? lock(sorted[index]!, () => acquire(index + 1))
    : operation();
  return acquire(0);
}
