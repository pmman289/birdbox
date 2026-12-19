import { computed, ref, shallowRef, type Ref } from "vue";
import type { OspfRuntimeResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import { useWorkspaceRuntime } from "../shared/use-workspace-runtime";
import { areaCount, summarizeRuntime, type RuntimeSummary } from "./runtime-summary";

const unchecked: RuntimeSummary = {
  error: null, v2: "未检查", v3: "未检查", neighbors: 0, routes: 0,
  neighborDetails: [], routeDetails: [], routesTruncated: false,
};

/** Runtime reads may outlive a domain selection. Never publish the previous
 * domain's response or delay a successful edit while waiting for a router. */
export function useOspfRuntime(active: () => boolean, liveDomain: () => string | null, selected: Ref<string>) {
  const runtimeByNode = shallowRef<Record<string, RuntimeSummary>>({});
  const runtimeLoadError = ref("");
  const selectedRuntime = computed(() => runtimeByNode.value[selected.value] ?? unchecked);
  const runtimeAreaCount = computed(() => areaCount(selectedRuntime.value));
  const neighborDetailsUnavailable = computed(() => selectedRuntime.value.neighbors > 0 && !selectedRuntime.value.neighborDetails.length);
  const routeDetailsUnavailable = computed(() => selectedRuntime.value.routes > 0 && !selectedRuntime.value.routeDetails.length);

  function clear(): void {
    runtimeByNode.value = {};
    runtimeLoadError.value = "";
  }

  const poll = useWorkspaceRuntime(active, 15_000, async signal => {
    const domainId = liveDomain();
    if (!domainId) return clear();
    try {
      const response = await api<OspfRuntimeResponse>(`/api/ospf/${encodeURIComponent(domainId)}/runtime`, { signal });
      if (signal.aborted || liveDomain() !== domainId) return;
      if (response.domainId && response.domainId !== domainId) throw new Error("运行态与当前 OSPF 域不匹配");
      runtimeByNode.value = Object.fromEntries(response.nodes.map(item => [item.nodeId, summarizeRuntime(item.runtime)]));
      runtimeLoadError.value = "";
    } catch (error) {
      if (signal.aborted || liveDomain() !== domainId) return;
      runtimeByNode.value = {};
      runtimeLoadError.value = error instanceof Error ? error.message : "OSPF 运行态加载失败";
    }
  });

  function resetRuntime(): void {
    poll.cancel();
    clear();
  }

  return {
    runtimeByNode, runtimeLoadError, selectedRuntime, runtimeAreaCount, neighborDetailsUnavailable,
    routeDetailsUnavailable, resetRuntime, refreshRuntime: poll.refresh,
  };
}
