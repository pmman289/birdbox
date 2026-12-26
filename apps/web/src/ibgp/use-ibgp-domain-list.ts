import { ref, watch } from "vue";
import type { IbgpDomainListResponse } from "@birdbox/contracts/api";
import type { IbgpDomain, Inventory } from "@birdbox/contracts/inventory";

import { positiveInteger } from "../shared/receipt-shapes";
import { api } from "../shared/api-client";
import { useLatestRead } from "../shared/use-latest-read";

interface DomainOptions {
  active: () => boolean;
  canReload: () => boolean;
  select: () => void;
  read?: (signal: AbortSignal) => Promise<IbgpDomainListResponse>;
}

/** Automatic loads may replace a clean workspace. A comparison stays separate
 * until the operator chooses how to handle the newer inventory. */
export function useIbgpDomainList({ active, canReload, select, read }: DomainOptions) {
  const domains = ref<IbgpDomain[]>([]);
  const inventoryRevision = ref<number | null | undefined>(undefined);
  const inventorySnapshot = ref<Inventory | null>(null);
  const loading = ref(false);
  const error = ref("");
  const conflict = ref(false);
  const reloadKey = ref(0);
  const get = read ?? (signal => api<IbgpDomainListResponse>("/api/ibgp-domains", { signal }));
  function checked(response: IbgpDomainListResponse) {
    if (!positiveInteger(response.inventoryRevision)) throw new Error("未取得有效库存版本，请重新加载");
    return response;
  }
  const comparison = useLatestRead(async signal => checked(await get(signal)));

  function clearConflict() {
    comparison.reset();
    conflict.value = false;
    error.value = "";
  }

  function adopt(response: IbgpDomainListResponse) {
    inventoryRevision.value = checked(response).inventoryRevision;
    inventorySnapshot.value = response.inventory;
    domains.value = response.domains;
    clearConflict();
  }

  async function load(signal: AbortSignal) {
    loading.value = true;
    error.value = "";
    try {
      const response = await get(signal);
      if (signal.aborted || !active() || !canReload()) return;
      adopt(response);
      select();
    } catch (cause) {
      if (!signal.aborted && active() && canReload()) error.value = cause instanceof Error ? cause.message : "无法加载 iBGP 域";
    } finally {
      if (!signal.aborted) loading.value = false;
    }
  }

  watch([active, reloadKey], ([visible], _, onCleanup) => {
    if (!visible) comparison.reset();
    if (!visible || !canReload()) return;
    const controller = new AbortController();
    onCleanup(() => {
      controller.abort();
      loading.value = false;
    });
    void load(controller.signal);
  }, { immediate: true });

  function compareLatest() {
    if (!active() || !conflict.value) return;
    comparison.reset();
    void comparison.refresh();
  }

  return {
    inventorySnapshot, inventoryRevision, domains, loading, error, conflict, reloadKey,
    latestContext: comparison.data, comparing: comparison.loading, comparisonError: comparison.error,
    adopt, compareLatest, clearConflict,
  };
}
