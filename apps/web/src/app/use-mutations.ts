import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, inject, onBeforeUnmount, onMounted, provide, reactive, useTemplateRef, type InjectionKey } from "vue";
import type { MutationStartEventDetail } from "../shared/events";
import type { MutationWaitPresentation } from "../shared/interaction-state";

type PostReadback = (path: string, committed: boolean) => boolean;
const readbacks: InjectionKey<Set<PostReadback>> = Symbol("post-readbacks");

/** Only an editor currently submitting this request should replace the
 * shell's usual refresh with a target-specific inventory check. */
export function usePostReadback(ownsRequest: PostReadback): void {
  const owners = inject(readbacks, null);
  owners?.add(ownsRequest);
  onBeforeUnmount(() => owners?.delete(ownsRequest));
}

export function useMutations(reconcile: (committed: boolean) => Promise<void>) {
  const owners = new Set<PostReadback>();
  provide(readbacks, owners);
  const dialog = useTemplateRef<HTMLDialogElement>("mutationDialog");
  const pending = reactive(new Map<number, MutationWaitPresentation>());
  const current = computed(() => [...pending.values()].at(-1) ?? null);
  let timer: number | undefined;

  function start(event: CustomEvent<MutationStartEventDetail>): void {
    pending.set(event.detail.requestId, event.detail.presentation);
    showDialog(dialog.value);
  }

  function end(event: CustomEvent<{ requestId: number }>): void {
    pending.delete(event.detail.requestId);
    if (!pending.size) closeDialog(dialog.value);
  }

  function schedule(event: CustomEvent<{ path: string; method: string }>): void {
    // SessionEditor reconciles an apply against its exact draft and revision.
    if (event.detail.path === "/api/sessions/apply") return;
    const committed = event.type === "birdbox:deployment-committed";
    if (event.detail.method === "POST" && [...owners].some(owns => owns(event.detail.path, committed))) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void reconcile(committed), 0);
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
