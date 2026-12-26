import { onScopeDispose, watch } from "vue";

/** Only an active drag owns the Escape listener. Workspaces stay mounted
 * between tabs, so binding this for an entire component would intercept input
 * from unrelated workspaces. The same guard handles window deactivation. */
export function useDragCancellation(dragging: () => boolean, cancel: () => void) {
  watch(dragging, (active, _, cleanup) => {
    if (!active) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    cleanup(() => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
    });
  }, { flush: "sync" });
  onScopeDispose(cancel);
}
