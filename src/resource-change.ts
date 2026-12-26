import type { DeploymentReport } from "../packages/contracts/src/api.js";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import { validateInventory } from "./bird-inventory.js";
import type { DiffStyle } from "./config-diff.js";
import { enabledResourceProbe, passedPreflight, resourcePreview, type ProbeCollection } from "./config-preflight.js";
import { fail } from "./errors.js";
import { putResource } from "./inventory-domain.js";
import { resourceChangeNodeIds } from "./resource-impact.js";
import type { ResourceOperations } from "./resource-operations.js";
import type { DeploymentHooks } from "./deployment-service.js";
import type { AcceptedReview } from "./resource-review.js";

type Resource<K extends ProbeCollection> = Inventory[K][number];
interface Change<K extends ProbeCollection> {
  resource: Resource<K>;
  previous?: Resource<K> | null;
  revision: number | null;
  review?: AcceptedReview;
}

/** replace/append writes only the target array, and validateInventory
 * constructs fresh normalized entries. Keep unrelated large IRR lists shared. */
export function resourceDraft(current: Inventory, collection: ProbeCollection): Inventory {
  return { ...current, [collection]: current[collection].slice() };
}

/** A scope change must also remove the declaration from former owners.
 * Disabled drafts are shown as saved and separately probed as enabled. */
export async function previewResourceChange<K extends ProbeCollection>(
  operations: ResourceOperations, collection: K, current: Inventory, inventory: Inventory,
  { previous, resource }: Change<K>, options: { signal?: AbortSignal; style?: DiffStyle; mainOnly?: boolean },
) {
  const scope = resourceChangeNodeIds(current, previous ?? resource, resource);
  const probe = enabledResourceProbe(inventory, collection, resource.id);
  const checks = await operations.previewConfigs(current, inventory, scope, { ...options, probe });
  const configs = checks.map(check => ({
    ...resourcePreview(check), ...(options.mainOnly && { previousConfig: check.previousConfig }),
  }));
  const valid = scope.length > 0 && passedPreflight(scope, checks);
  return { configs, valid };
}

/** Materialization may have awaited an IRR lookup or a deployment lock.
 * Recheck the original revision and lease inside every commit attempt. */
export async function commitResourceChange<K extends ProbeCollection>(
  operations: ResourceOperations, collection: K, { resource, previous, revision, review }: Change<K>,
  validate?: (before: Inventory, draft: Inventory) => Inventory,
  hooks?: DeploymentHooks,
) {
  const result = await operations.mutateResources(async (draft, before) => {
    operations.assertPrepared(revision, before);
    review?.assertActive();
    const resources: Resource<K>[] = draft[collection];
    const existing = resources.find(item => item.id === resource.id);
    if (!!previous !== !!existing || (previous && previous.id !== resource.id)) {
      fail(409, "资源与原提交目标不一致，请重新加载", "STATE_CONFLICT");
    }
    putResource(resources, resource);
    const checked = validate?.(before, draft);
    if (!resource.enabled) {
      await operations.checkDisabled(checked ?? validateInventory(draft), collection, resource.id);
      review?.assertActive();
    }
    return resourceChangeNodeIds(before, previous ?? resource, resource);
  }, scope => scope, hooks);
  review?.complete();
  return result;
}

/** The revision on a receipt belongs to the committed snapshot, never a
 * subsequent read which could already include another writer's changes. */
export function resourceReceipt(
  { store, events }: Pick<ResourceOperations, "store" | "events">, state: Inventory, deployment: DeploymentReport,
) {
  return { inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() };
}
