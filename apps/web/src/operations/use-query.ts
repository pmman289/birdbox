import { computed, ref, shallowRef, watch } from "vue";
import { birdCommand, type BirdCommand } from "../../../../packages/contracts/src/bird-command.js";
import type { BirdOptions, BirdQuery, BirdQueryResult } from "@birdbox/contracts/bird-operations";
import { useLatestRead } from "../shared/use-latest-read";
import { queryBird, type BirdTarget } from "./bird-client";

export function useBirdQuery(
  target: () => BirdTarget, parameters: () => [BirdQuery, BirdOptions],
) {
  const command = computed(() => {
    const [op, args] = parameters();
    try { return birdCommand(op, args); } catch (cause) {
      return cause instanceof Error ? cause.message : "请核对查询条件";
    }
  });
  const submitted = shallowRef<BirdCommand<BirdQuery>>();
  const displayError = ref("");
  const read = useLatestRead<BirdQueryResult>(signal => {
    const item = submitted.value!;
    return queryBird(target(), item.op, item.args, signal);
  });
  const error = computed(() => displayError.value || read.error.value);
  const dirty = computed(() => {
    const current = command.value;
    return !!submitted.value && (typeof current === "string" || current.op !== submitted.value.op
      || current.text !== submitted.value.text || current.args.page !== submitted.value.args.page);
  });
  function clear() {
    submitted.value = undefined;
    displayError.value = "";
    read.reset();
  }
  function run() {
    clear();
    if (typeof command.value === "string") {
      displayError.value = command.value;
      return;
    }
    submitted.value = command.value;
    return read.refresh();
  }
  watch([() => target().node.id, () => target().revision], clear);
  return { command, run, clear, result: read.data, loading: read.loading, error, dirty };
}
