import { onBeforeUnmount, onMounted, watch } from "vue";

/** Explicit domain changes supersede reads. Timer ticks never interrupt a slow read. */
export function useWorkspaceRuntime(
  active: () => boolean,
  intervalMs: number,
  read: (signal: AbortSignal) => Promise<void>,
  selection: () => unknown = () => null,
) {
  let current: AbortController | null = null;
  let timer: number | null = null;
  let mounted = false;

  function cancel(): void {
    current?.abort();
    current = null;
  }

  async function refresh(): Promise<void> {
    cancel();
    if (!mounted || !active() || document.hidden) return;
    const controller = new AbortController();
    current = controller;
    try {
      await read(controller.signal);
    } finally {
      if (current === controller) current = null;
    }
  }

  function handleVisibility(): void {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    if (!mounted || !active() || document.hidden) {
      cancel();
      return;
    }
    timer = window.setInterval(() => {
      if (!current) void refresh();
    }, intervalMs);
    void refresh();
  }

  watch([active, selection], handleVisibility);
  onMounted(() => {
    mounted = true;
    document.addEventListener("visibilitychange", handleVisibility);
    handleVisibility();
  });
  onBeforeUnmount(() => {
    mounted = false;
    document.removeEventListener("visibilitychange", handleVisibility);
    handleVisibility();
  });
  return { refresh, cancel };
}
