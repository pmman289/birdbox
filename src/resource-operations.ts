import type { ChangeEvent } from "../packages/contracts/src/api.js";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import type { createConfigPreflight, ProbeCollection } from "./config-preflight.js";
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
