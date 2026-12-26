import { computed, onBeforeUnmount, onMounted, reactive, useTemplateRef } from "vue";
import type { MutationStartEventDetail } from "../shared/events";
import type { MutationWaitPresentation } from "../shared/interaction-state";

export function useMutations(reconcile: (committed: boolean) => Promise<void>) {
  const dialog = useTemplateRef<HTMLDialogElement>("mutationDialog");
  const pending = reactive(new Map<number, MutationWaitPresentation>());
  const current = computed(() => [...pending.values()].at(-1) ?? null);
  let timer: number | undefined;

  function start(event: CustomEvent<MutationStartEventDetail>): void {
    pending.set(event.detail.requestId, event.detail.presentation);
    if (!dialog.value?.open) dialog.value?.showModal();
  }

  function end(event: CustomEvent<{ requestId: number }>): void {
    pending.delete(event.detail.requestId);
    if (!pending.size) dialog.value?.close();
  }

  function schedule(event: CustomEvent<{ path: string; method: string }>): void {
    // SessionEditor reconciles an apply against its exact draft and revision.
    if (event.detail.path === "/api/sessions/apply") return;
    // NodeEditor owns the read-back for a lost first Agent save. A concurrent
    // dashboard reload would invalidate the snapshot it is checking.
    if (event.type === "birdbox:unknown-mutation-outcome"
      && event.detail.path === "/api/nodes" && event.detail.method === "POST") return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void reconcile(event.type === "birdbox:deployment-committed"), 0);
  }

  onMounted(() => {
    window.addEventListener("birdbox:mutation-start", start);
    window.addEventListener("birdbox:mutation-end", end);
    window.addEventListener("birdbox:unknown-mutation-outcome", schedule);
    window.addEventListener("birdbox:deployment-committed", schedule);
  });
  onBeforeUnmount(() => {
    window.clearTimeout(timer);
    window.removeEventListener("birdbox:mutation-start", start);
    window.removeEventListener("birdbox:mutation-end", end);
    window.removeEventListener("birdbox:unknown-mutation-outcome", schedule);
    window.removeEventListener("birdbox:deployment-committed", schedule);
    pending.clear();
    dialog.value?.close();
  });
  return current;
}
