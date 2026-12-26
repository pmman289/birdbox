import { computed, ref, watch } from "vue";

export type ConnectionStep = "idle" | "a" | "b" | "config";
type Endpoint = { id: string; name: string };

export function useConnectionSelection(
  nodes: () => ReadonlyArray<Endpoint>,
  onPair: (from: string, to: string) => void,
) {
  const step = ref<ConnectionStep>("idle");
  const first = ref<string | null>(null);
  const second = ref<string | null>(null);
  const from = computed(() => nodes().find(n => n.id === first.value));
  const to = computed(() => nodes().find(n => n.id === second.value));
  const choosing = computed(() => step.value === "a" || step.value === "b");

  function clear() {
    step.value = "idle";
    first.value = second.value = null;
  }

  function start() {
    if (nodes().length < 2) return;
    clear();
    step.value = "a";
  }

  function connect(source: string, target: string) {
    if (source === target || !nodes().some(n => n.id === source) || !nodes().some(n => n.id === target)) return;
    first.value = source;
    second.value = target;
    step.value = "config";
    onPair(source, target);
  }

  function choose(id: string) {
    if (step.value === "b" && first.value) {
      connect(first.value, id);
      return;
    }
    if (!nodes().some(n => n.id === id) || nodes().length < 2) return;
    first.value = id;
    second.value = null;
    step.value = "b";
  }

  function port(id: string) {
    if (step.value === "b" && first.value === id) clear();
    else choose(id);
  }

  function change(target: "a" | "b") {
    if (target === "a") start();
    else if (first.value) {
      second.value = null;
      step.value = "b";
    }
  }

  watch([from, to, () => nodes().length], ([a, b, count]) => {
    if (count < 2 || (first.value && !a) || (second.value && !b)) clear();
  });

  return { step, first, second, from, to, choosing, start, connect, choose, port, change, clear };
}
