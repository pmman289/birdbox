import { computed, shallowRef, type Ref } from "vue";
import { api, ApiError } from "../shared/api-client";

interface Context {
  inventoryRevision: number | null;
  resource: { id: string } | null;
}

interface Target {
  id: string | null;
  outcome: "unknown" | "committed" | "conflict";
}

/** Keep the identity reserved by preflight until the operator compares the
 * current inventory. Do not switch a new draft to PUT until that read confirms
 * the resource exists. An error during comparison must retain the same ID. */
export function useEditorRecovery<T extends Context>(collection: () => string, editingId: Ref<string | null>) {
  const target = shallowRef<Target | null>(null);
  const comparison = shallowRef<T | null>(null);
  const conflict = computed(() => target.value !== null);
  const status = computed(() => {
    const pending = target.value;
    if (!pending || pending.outcome === "conflict") return "";
    const reason = pending.outcome === "committed" ? "已提交，清理尚未完成" : "提交结果待核对";
    return reason + (pending.id ? `。请核对资源 ${pending.id} 的最新配置。` : "。请核对最新库存。");
  });

  function clear() {
    comparison.value = null;
    target.value = null;
  }

  function record(error: unknown, candidateId?: string) {
    if (target.value || !(error instanceof ApiError)) return;
    if (!error.unknownOutcome && !error.committed && error.code !== "STATE_CONFLICT") return;
    target.value = {
      id: editingId.value ?? candidateId ?? null,
      outcome: error.committed ? "committed" : error.unknownOutcome ? "unknown" : "conflict",
    };
    comparison.value = null;
  }

  async function read(signal?: AbortSignal): Promise<T> {
    const id = target.value?.id ?? editingId.value;
    comparison.value = null;
    const path = `/api/${collection()}/editor-context` + (id ? "?id=" + encodeURIComponent(id) : "");
    const result = await api<T>(path, { signal });
    if (!Number.isSafeInteger(result.inventoryRevision) || Number(result.inventoryRevision) < 1
      || (result.resource !== null && (!id || result.resource?.id !== id))) {
      throw new Error("无法确认最新库存版本或资源编号，请重新读取。");
    }
    return result;
  }

  function compare(context: T) {
    target.value ??= { id: editingId.value, outcome: "conflict" };
    comparison.value = context;
  }
  return { conflict, status, comparison, clear, record, read, compare };
}
