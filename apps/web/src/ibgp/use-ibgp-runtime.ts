import { computed, shallowReactive, watch, type Ref } from "vue";

import type { DashboardRuntimeResponse, NodeRuntime } from "@birdbox/contracts/api";
import type { BgpSession, IbgpAdjacency, IbgpDomain } from "@birdbox/contracts/inventory";
import { api } from "../shared/api-client";
import { useWorkspaceRuntime } from "../shared/use-workspace-runtime";

interface EndpointState {
  pending: boolean;
  runtime?: NodeRuntime;
  revision?: number | null;
  error?: string;
}

export function endpointStatus(session: BgpSession | null, enabled: boolean, state?: EndpointState) {
  const unknown = (label: string) => ({ label, tone: "status-unknown" });
  if (!session) return unknown("尚未应用");
  if (!enabled || !session.enabled) return unknown("已停用");
  if (!state?.runtime) {
    if (state?.pending) return unknown("读取中");
    return state?.error ? { label: "读取失败", tone: "status-warning" } : unknown("未获取");
  }
  const protocol = state.runtime.protocols.find(item => item.name === session.protocolName);
  if (!protocol?.configured) return unknown("未配置");
  if (protocol.disabled) return unknown("已停用");
  if (protocol.established) return { label: "已建立", tone: "status-established" };
  return { label: protocol.state || "未连接", tone: "status-warning" };
}

/** Never resolve a live endpoint from an editable protocol name. An ID match
 * also has to belong to this pair and this managed domain. */
export function appliedAdjacency(domain: IbgpDomain | undefined, draft: IbgpAdjacency | null) {
  if (!domain || !draft) return null;
  return domain.adjacencies.find(edge => edge.id === draft.id
    && edge.leftNodeId === draft.leftNodeId && edge.rightNodeId === draft.rightNodeId) ?? null;
}

export function appliedSession(
  domainId: string, edge: IbgpAdjacency | null, sessions: readonly BgpSession[], side: "left" | "right",
) {
  if (!edge) return null;
  const id = side === "left" ? edge.leftSessionId : edge.rightSessionId;
  const nodeId = side === "left" ? edge.leftNodeId : edge.rightNodeId;
  return sessions.find(item => item.id === id && item.nodeId === nodeId &&
    item.managedBy?.domainId === domainId && item.managedBy.adjacencyId === edge.id) ?? null;
}

/** Only inspect the selected endpoints. A slow or unreachable neighbor cannot
 * delay rendering the local result, or overwrite a subsequently selected pair. */
export function useIbgpRuntime(
  active: () => boolean,
  selected: Readonly<Ref<IbgpAdjacency | null>>,
  revision: Readonly<Ref<number | null | undefined>>,
) {
  const endpoints = shallowReactive(new Map<string, EndpointState>());
  const pending = computed(() => [...endpoints.values()].some(state => state.pending));
  const failures = computed(() => [...endpoints].flatMap(([nodeId, state]) =>
    state.error ? [{ nodeId, error: state.error }] : []));
  watch([selected, active], () => endpoints.clear(), { flush: "sync" });

  async function inspect(nodeId: string, pair: IbgpAdjacency, signal: AbortSignal) {
    const current = () => !signal.aborted && selected.value === pair && active();
    endpoints.set(nodeId, { ...endpoints.get(nodeId), pending: true });
    try {
      const { runtime, inventoryRevision } = await api<DashboardRuntimeResponse>(`/api/nodes/${encodeURIComponent(nodeId)}/runtime`, { signal });
      if (!current()) return;
      if (runtime?.nodeId !== nodeId || !Array.isArray(runtime.protocols)) throw new Error("运行状态与所选节点不匹配");
      if (!runtime.reachable || runtime.error) throw new Error(runtime.error || "节点不可达");
      if (runtime.bird2 === false) throw new Error("节点 BIRD 2 不可用");
      endpoints.set(nodeId, { runtime, pending: false, revision: inventoryRevision });
    } catch (error) {
      if (current()) endpoints.set(nodeId, { error: error instanceof Error ? error.message : "读取失败", pending: false });
    }
  }

  const { refresh } = useWorkspaceRuntime(() => active() && !!selected.value?.enabled, 10_000, async signal => {
    const pair = selected.value;
    if (!pair?.enabled) return;
    await Promise.all([inspect(pair.leftNodeId, pair, signal), inspect(pair.rightNodeId, pair, signal)]);
  }, () => selected.value);

  function status(session: BgpSession | null) {
    const state = session ? endpoints.get(session.nodeId) : undefined;
    if (state?.revision != null && revision.value != null && revision.value !== state.revision) {
      return { label: "库存版本不符", tone: "status-warning" };
    }
    return endpointStatus(session, !!selected.value?.enabled, state);
  }

  return { refresh, status, failures, pending };
}
