import { ref, watch } from "vue";

/** A preview is issued after the controller finishes checking the nodes.
 * Start the estimate when the response arrives. The server checks the real
 * deadline again after acquiring its lock. Recalculate on click as browsers
 * can suspend the interval while a tab is in the background. */
export function useReviewTimer(ticket: () => string | undefined, ttlMs: number) {
  const remaining = ref(0);
  let deadline = 0;
  let monotonicDeadline = 0;
  function active() {
    const ms = Math.min(deadline - Date.now(), monotonicDeadline - performance.now());
    remaining.value = Math.max(0, Math.ceil(ms / 1000));
    return remaining.value > 0;
  }
  watch(ticket, (id, _, onCleanup) => {
    deadline = id ? Date.now() + ttlMs : 0;
    monotonicDeadline = id ? performance.now() + ttlMs : 0;
    if (!active()) return;
    const timer = window.setInterval(() => {
      if (!active()) window.clearInterval(timer);
    }, 1000);
    onCleanup(() => window.clearInterval(timer));
  }, { flush: "sync" });
  return { remaining, active };
}
