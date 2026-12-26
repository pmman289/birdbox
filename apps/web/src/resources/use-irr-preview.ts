import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { api } from "../shared/api-client";
import { irrLookup, type Draft } from "./policy-draft";

interface IrrResponse { entries: string[]; count: number }
type Resolve = (body: string, signal: AbortSignal) => Promise<IrrResponse>;

/** A test expansion is a read-only snapshot. It must not replace the saved
 * entries or the preview payload used to apply a reviewed configuration. */
export function useIrrPreview(draft: Draft, resolve?: Resolve) {
  const entries = shallowRef<string[] | null>(null);
  const pending = ref(false);
  const lookup = computed(() => JSON.stringify(irrLookup(draft)));
  const read = resolve ?? ((body, signal) => api<IrrResponse>("/api/defines/irr/resolve", {
    method: "POST", mutationWait: false, signal, body,
  }));
  let current: AbortController | undefined;

  function reset() {
    current?.abort();
    current = undefined;
    pending.value = false;
    entries.value = null;
  }

  async function expand() {
    if (!irrLookup(draft)) return;
    reset();
    const controller = new AbortController();
    current = controller;
    pending.value = true;
    try {
      const result = await read(lookup.value, controller.signal);
      if (controller.signal.aborted) return;
      entries.value = result.entries;
      return result.count;
    } catch (cause) {
      if (!controller.signal.aborted) throw cause;
    } finally {
      if (current === controller) {
        current = undefined;
        pending.value = false;
      }
    }
  }

  watch(lookup, reset, { flush: "sync" });
  onScopeDispose(reset);
  return { entries, pending, expand, reset };
}
