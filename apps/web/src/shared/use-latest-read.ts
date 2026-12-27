import { onScopeDispose, ref, shallowRef } from "vue";

/** Status and detail reads have separate lifetimes. Only the current read may
 * publish its result, including when a transport ignores cancellation. */
export function useLatestRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const data = shallowRef<T | null>(null);
  const loading = ref(false);
  const error = ref("");
  let request: AbortController | undefined;

  // A departing dialog can stop work now and clear its last frame later.
  function cancel() {
    request?.abort();
    request = undefined;
  }

  function reset() {
    cancel();
    data.value = null;
    loading.value = false;
    error.value = "";
  }

  async function refresh() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading.value = true;
    error.value = "";
    try {
      const result = await read(controller.signal);
      if (request === controller) data.value = result;
    } catch (cause) {
      if (request === controller) error.value = cause instanceof Error ? cause.message : "无法读取节点数据，请重试。";
    } finally {
      if (request === controller) {
        request = undefined;
        loading.value = false;
      }
    }
  }
  onScopeDispose(reset);
  return { data, loading, error, refresh, cancel, reset };
}
