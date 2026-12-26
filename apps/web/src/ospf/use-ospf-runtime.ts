import { computed, ref, shallowRef, type Ref } from "vue";
import type { OspfNodeConfig } from "@birdbox/contracts/inventory";
import type { OspfRuntimeResponse, OspfRuntimeResult } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import { useWorkspaceRuntime } from "../shared/use-workspace-runtime";
import { areaCount, summarizeRuntime, type RuntimeSummary } from "./runtime-summary";

const unchecked: RuntimeSummary = {
  error: null, versions: { v2: { label: "未采集", tone: "waiting" }, v3: { label: "未采集", tone: "waiting" } },
  neighbors: 0, routes: 0, hasRoutes: false,
  neighborDetails: [], routeDetails: [], routesTruncated: false,
};

/** Runtime reads may outlive a domain selection. Never publish the previous
 * domain's response or delay a successful edit while waiting for a router. */
export function useOspfRuntime(active: () => boolean, liveDomain: () => string | null, selected: Ref<string>, members: () => ReadonlyMap<string, OspfNodeConfig>) {
  const responses = shallowRef<Record<string, OspfRuntimeResult>>({});
  const runtimeByNode = computed(() => {
    const results: Record<string, RuntimeSummary> = {};
    for (const [id, config] of members()) {
      const runtime = responses.value[id];
      if (config.enabled && runtime) results[id] = summarizeRuntime(runtime, config.versions);
    }
    return results;
  });
  const runtimeLoadError = ref("");
  const selectedRuntime = computed(() => runtimeByNode.value[selected.value] ?? unchecked);
  const runtimeAreaCount = computed(() => areaCount(selectedRuntime.value));
  const neighborDetailsUnavailable = computed(() => selectedRuntime.value.neighbors > 0 && !selectedRuntime.value.neighborDetails.length);
  const routeDetailsUnavailable = computed(() => selectedRuntime.value.routes > 0 && !selectedRuntime.value.routeDetails.length);

  function clear(): void {
    responses.value = {};
    runtimeLoadError.value = "";
  }

  const poll = useWorkspaceRuntime(active, 15_000, async signal => {
    const domainId = liveDomain();
    if (!domainId) return clear();
    try {
      const response = await api<OspfRuntimeResponse>(`/api/ospf/${encodeURIComponent(domainId)}/runtime`, { signal });
      if (signal.aborted || liveDomain() !== domainId) return;
      if (response.domainId && response.domainId !== domainId) throw new Error("运行态与当前 OSPF 域不匹配");
      responses.value = Object.fromEntries(response.nodes.map(item => [item.nodeId, item.runtime]));
      runtimeLoadError.value = "";
    } catch (error) {
      if (signal.aborted || liveDomain() !== domainId) return;
      responses.value = {};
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
