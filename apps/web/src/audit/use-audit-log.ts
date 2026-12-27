import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from "vue";
import type { AuditPage } from "@birdbox/contracts/audit";
import { api } from "../shared/api-client";
import { auditPath, readPage, type AuditFilters } from "./audit-model";

export const emptyAuditFilters: AuditFilters = {
  actor: "", outcome: "", search: "", stage: "", objectId: "", nodeId: "", from: "", until: "",
};

export function useAuditLog(active: () => boolean) {
  const filters = reactive<AuditFilters>({ ...emptyAuditFilters });
  const history = shallowRef<string[]>([]);
  const page = shallowRef<AuditPage>();
  const pending = ref(false);
  const error = ref("");
  const applied = ref("");
  let current: AbortController | undefined;
  const dirty = computed(() => applied.value !== JSON.stringify(filters));

  async function fetchPage(cursors: string[]): Promise<boolean> {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    const before = cursors.at(-1);
    pending.value = true;
    error.value = "";
    const key = JSON.stringify(filters);
    try {
      const body = await api<unknown>(auditPath(filters, before), { signal: controller.signal });
      if (controller.signal.aborted) return false;
      const result = readPage(body, before);
      page.value = result;
      history.value = cursors;
      applied.value = key;
      return true;
    } catch (reason) {
      if (!controller.signal.aborted) error.value = reason instanceof Error ? reason.message : "读取审计记录失败";
      return false;
    } finally {
      if (current === controller) {
        current = undefined;
        pending.value = false;
      }
    }
  }

  function search(): void { void fetchPage([]); }
  function reset(): void {
    Object.assign(filters, emptyAuditFilters);
    search();
  }
  function previous() {
    if (!pending.value && !dirty.value && history.value.length) return fetchPage(history.value.slice(0, -1));
  }
  function next() {
    const cursor = page.value?.nextBefore;
    if (!pending.value && !dirty.value && cursor) return fetchPage([...history.value, cursor]);
  }
  watch(active, visible => {
    if (!visible) current?.abort();
    else if (!page.value || !dirty.value) void fetchPage(history.value);
  }, { immediate: true });
  onBeforeUnmount(() => current?.abort());
  return { filters, history, pending, dirty, page, error, search, previous, next, reset };
}
