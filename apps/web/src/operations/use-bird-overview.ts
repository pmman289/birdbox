import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useLatestRead } from "../shared/use-latest-read";
import { queryBird, type BirdTarget } from "./bird-client";
import { daemonInfo } from "./presentation";

/** A failed socket must not hide the service, logs or inventory. The three
 * reads have separate error states and can be retried independently. */
export function useBirdOverview(target: () => BirdTarget | null, active: () => boolean) {
  const live = ref(false);
  const status = useLatestRead(signal => queryBird(target()!, "status", {}, signal));
  const protocols = useLatestRead(signal => queryBird(target()!, "details", {}, signal));
  const config = useLatestRead(signal => queryBird(target()!, "config-status", {}, signal));
  const busy = computed(() => status.loading.value || protocols.loading.value || config.loading.value);
  const info = computed(() => daemonInfo(status.data.value?.output || ""));
  const pending = computed(() => daemonInfo(config.data.value?.output || "").unconfirmed);
  const countdown = ref<number | null>(null);
  const generation = ref(0);
  let poll: number | undefined;
  let tick: number | undefined;

  function reset() {
    status.reset();
    protocols.reset();
    config.reset();
    window.clearInterval(tick);
    countdown.value = null;
  }
  function refresh() {
    if (!active() || !target()) return;
    generation.value++;
    void status.refresh();
    void config.refresh();
    void protocols.refresh();
  }
  watch([active, () => target()?.node.id, () => target()?.revision], ([yes], old) => {
    if (!yes || old?.[1] !== target()?.node.id || old?.[2] !== target()?.revision) reset();
    if (yes) refresh();
  }, { immediate: true });

  watch(config.data, result => {
    window.clearInterval(tick);
    countdown.value = null;
    if (!result || !pending.value) return;
    const seconds = Number(/undo in ([\d.]+) s/i.exec(result.output)?.[1]);
    if (!Number.isFinite(seconds) || seconds < 0) return;
    const until = Date.now() + seconds * 1000;
    countdown.value = Math.ceil(seconds);
    tick = window.setInterval(() => {
      countdown.value = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (!countdown.value && !document.hidden && !config.loading.value && active()) {
        window.clearInterval(tick);
        void config.refresh();
      }
    }, 1000);
  });

  watch([live, busy, active], () => {
    window.clearTimeout(poll);
    if (!live.value || !active() || busy.value) return;
    const run = () => {
      if (!live.value || !active()) return;
      if (document.hidden || document.querySelector("dialog[open]")) poll = window.setTimeout(run, 10_000);
      else refresh();
    };
    poll = window.setTimeout(run, 10_000);
  });
  onBeforeUnmount(() => { window.clearTimeout(poll); window.clearInterval(tick); });
  return { live, busy, status, protocols, config, info, pending, countdown, generation, refresh };
}
