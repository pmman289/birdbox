import type { ChangeEvent } from "../packages/contracts/src/api.js";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import { createConfigPreflight, preflightDisabledResource, type ProbeCollection } from "./config-preflight.js";
import { fail } from "./errors.js";
import { logger } from "./logger.js";
import { redactDiagnostic } from "./secret-redaction.js";
import type { WithDeploymentLock } from "./deployment-coordinator.js";
import type { DeploymentService } from "./deployment-service.js";
import type { InventoryStore } from "./store.js";

export interface ResourceOperations {
  store: InventoryStore;
  makeId(prefix: string): string;
  event(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  events(): ChangeEvent[];
  mutateResources: DeploymentService["mutateAndApply"];
  previewConfigs: ReturnType<typeof createConfigPreflight>;
  checkDisabled(inventory: Inventory, collection: ProbeCollection, id: string): Promise<void>;
  assertPrepared(revision: number | null, snapshot: Inventory): void;
}

export interface DomainOperations extends ResourceOperations {
  withDeploymentLock: WithDeploymentLock;
  discardDomainLayout(kind: "ibgp" | "ospf", domainId: string): Promise<void>;
}

interface Dependencies {
  store: InventoryStore;
  deploymentService: DeploymentService;
  withDeploymentLock: WithDeploymentLock;
  makeId(prefix: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
}

export function createResourceOperations(options: Dependencies): DomainOperations {
  const { store, deploymentService, withDeploymentLock, makeId } = options;
  return {
    store, withDeploymentLock, makeId,
    events: () => options.getEvents(),
    event(level, message, nodeId = null) {
      const safe = redactDiagnostic(String(message ?? ""));
      logger.info("记录资源变更", { level, nodeId, message: safe.slice(0, 500) });
      return options.addEvent(level, safe, nodeId);
    },
    previewConfigs: createConfigPreflight(options),
    checkDisabled: preflightDisabledResource.bind(null, deploymentService),
    // Scope includes both former and current owners. Only the nodes with
    // changed BIRD files or system rules participate in the transaction.
    mutateResources: (mutator, scope, hooks) =>
      deploymentService.mutateAndApply(mutator, scope, { ...hooks, onlyChanges: true }),
    assertPrepared(revision, snapshot) {
      if (!Number.isSafeInteger(revision) || revision !== store.revisionOf(snapshot)) {
        fail(409, "库存在预检或同步期间已变化，请重新加载并对比，草稿已保留", "STATE_CONFLICT");
      }
    },
    async discardDomainLayout(kind, domainId) {
      try {
        await store.deleteTopologyLayout(kind, domainId);
      } catch (error) {
        // Do not misreport an already committed routing change as failed.
        logger.warn("域已删除，但未能清理拓扑坐标", { kind, domainId, error: redactDiagnostic(String(error)) });
      }
    },
  };
}
