import { onScopeDispose, ref, shallowRef } from "vue";
import type { OspfDomainListResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import { readDomains, type DomainSnapshot } from "./domain-draft";

interface DomainListOptions {
  flushLayout: () => Promise<void>;
  select: (snapshot: DomainSnapshot, preferActive: boolean) => void;
  read?: (signal: AbortSignal) => Promise<OspfDomainListResponse>;
}

export function useOspfDomainList(options: DomainListOptions) {
  const snapshot = shallowRef<DomainSnapshot | null>(null);
  const status = ref<"loading" | "ready" | "error">("loading");
  const error = ref("");
  const read = options.read ?? (signal => api<OspfDomainListResponse>("/api/ospf", { signal }));
  let current: AbortController | null = null;

  async function load(saved?: OspfDomainListResponse, preferActive = false): Promise<void> {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    status.value = "loading";
    error.value = "";
    try {
      // A discarded request must not race a later inventory after waiting on
      // a slow layout patch. Reconciliation can supply an already read list.
      await options.flushLayout();
      if (controller.signal.aborted) return;
      const response = saved ?? await read(controller.signal);
      if (controller.signal.aborted) return;
      snapshot.value = readDomains(response);
      status.value = "ready";
      options.select(snapshot.value, preferActive);
    } catch (cause) {
      if (controller.signal.aborted) return;
      status.value = "error";
      error.value = cause instanceof Error ? cause.message : "OSPF 域加载失败";
    } finally {
      if (current === controller) current = null;
    }
  }

  onScopeDispose(() => current?.abort());
  return { snapshot, status, error, load };
}
