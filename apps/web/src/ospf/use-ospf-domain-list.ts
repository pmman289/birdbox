import { onScopeDispose, ref, shallowRef } from "vue";
import type { OspfDomainListResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import { validDomain, object, positiveInteger } from "../shared/receipt-shapes";
import { readDomains, type DomainSnapshot } from "./domain-draft";

export type OspfReadback = { id: string; inventoryRevision: number; operation: "draft" | "apply" | "delete"; savedAt?: string };

function matchesCommit(response: OspfDomainListResponse, commit: OspfReadback): boolean {
  const { id, inventoryRevision, operation, savedAt } = commit;
  if (response.inventoryRevision !== inventoryRevision || !Array.isArray(response.domains)
      || !Array.isArray(response.inventory?.ospfDomains) || !object(response.drafts)) return false;
  const item = response.domains.find(domain => domain.id === id);
  const active = response.inventory.ospfDomains.find(domain => domain.id === id);
  const draft = response.drafts[id];
  if (operation === "delete") return !item && !active && !draft;
  if (!validDomain("ospf", item, id)) return false;
  if (operation === "apply") return validDomain("ospf", active, id) && !draft;
  return !!savedAt && draft?.savedAt === savedAt && draft.inventoryRevision === inventoryRevision
    && validDomain("ospf", draft.domain, id);
}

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

  async function load(saved?: OspfDomainListResponse, preferActive = false, commit?: OspfReadback): Promise<boolean> {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    status.value = "loading";
    error.value = "";
    try {
      // A discarded request must not race a later inventory after waiting on
      // a slow layout patch. Reconciliation can supply an already read list.
      await options.flushLayout();
      if (controller.signal.aborted) return false;
      const response = saved ?? await read(controller.signal);
      if (controller.signal.aborted) return false;
      if (!positiveInteger(response.inventoryRevision)) throw new Error("未取得有效库存版本，请重新加载");
      if (commit && !matchesCommit(response, commit)) throw new Error("读回的域或版本与提交回执不一致");
      snapshot.value = readDomains(response);
      status.value = "ready";
      options.select(snapshot.value, preferActive);
      return true;
    } catch (cause) {
      if (controller.signal.aborted) return false;
      status.value = commit && snapshot.value ? "ready" : "error";
      error.value = cause instanceof Error ? cause.message : "OSPF 域加载失败";
      return false;
    } finally {
      if (current === controller) current = null;
    }
  }

  onScopeDispose(() => current?.abort());
  return { snapshot, status, error, load };
}
