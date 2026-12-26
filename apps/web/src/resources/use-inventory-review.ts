import { ref, shallowRef } from "vue";
import type { Inventory } from "@birdbox/contracts/inventory";
import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import { ApiError } from "../shared/api-client";

interface InventoryResource { id: string }
export interface InventoryConflictState<T extends InventoryResource = InventoryResource> {
  original: T | null;
  latest?: T | null;
  resourceId: string | null;
  loading?: boolean;
  error?: string;
  revision?: number | null;
}

/** An open editor keeps the revision it actually displayed. A background
 * refresh must never grant permission to overwrite somebody else's edit. */
export function useInventoryReview<T extends InventoryResource>(resources: (inventory: Inventory) => T[]) {
  const { dashboard } = useDashboardStore();
  const revision = ref<number | null>(null);
  const conflict = shallowRef<InventoryConflictState<T> | null>(null);
  let original: T | null = null;

  function begin(resource?: T | null) {
    revision.value = dashboard.value?.inventoryRevision ?? null;
    original = resource ?? null;
    conflict.value = null;
  }

  function recordConflict(error: unknown, candidateId?: string) {
    if (!(error instanceof ApiError) || !(error.code === "STATE_CONFLICT" || error.unknownOutcome || error.committed)) return;
    // For a new resource with a lost response, check its reserved ID before
    // allowing the draft to become a second create request.
    conflict.value = { original, resourceId: original?.id ?? candidateId ?? null };
  }

  async function compare() {
    const current = conflict.value;
    if (!current || current.loading) return;
    const request = { ...current, loading: true, error: "" };
    conflict.value = request;
    try {
      const updated = await loadDashboard(dashboard.value?.node?.id, dashboard.value?.selectedPeer?.id);
      if (conflict.value !== request) return;
      if (!updated || updated.inventoryRevision == null) throw new Error("暂时无法读取库存版本，请重试");
      const latest = resources(updated.inventory).find(item => item.id === current.resourceId) ?? null;
      conflict.value = { ...current, latest, revision: updated.inventoryRevision };
    } catch (error) {
      if (conflict.value === request) {
        conflict.value = { original, resourceId: current.resourceId, error: error instanceof Error ? error.message : "读取最新版本失败" };
      }
    }
  }

  function accept(useSaved: boolean, showSaved: (resource: T) => void, keep: (id: string | null) => void) {
    const current = conflict.value;
    if (current?.revision == null || current.loading || current.latest === undefined) return;
    original = current.latest;
    conflict.value = null;
    if (useSaved && original) showSaved(original);
    // Opening the saved version may have read a newer dashboard. Only the
    // revision the user compared is eligible for the next request.
    revision.value = current.revision;
    if (!useSaved || !original) keep(original?.id ?? null);
  }

  return { revision, conflict, begin, recordConflict, compare, accept, saved: () => original };
}
