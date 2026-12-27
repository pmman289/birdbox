import { ref, shallowRef } from "vue";

import type { DashboardResponse, DashboardRuntimeResponse, NodeHealthResponse } from "@birdbox/contracts/api";

import { aggregateHealth } from "../../../../packages/contracts/src/dashboard-health.js";
import { api } from "../shared/api-client";
import { checkedDashboard, checkNodeHealth, checkRuntime } from "./dashboard-response";
import { isEbgpDashboardPeer } from "./peer-kind";
import { runtimeDashboardSnapshot, sessionProtocolEnabledSnapshot } from "./session-control-state";

const dashboardState = shallowRef<DashboardResponse | null>(null);
const dashboardLoading = ref(false);
const dashboardUpdatedAt = ref<number | null>(null);
const dashboardLoadGeneration = ref(0);
const inventoryChanged = ref(false);
const selectionLost = ref(false);
// A selection change may be authorized only for the exact edit which the
// operator agreed to discard. A later edit invalidates an in-flight choice.
const selectionLock = shallowRef<symbol | null>(null);
const healthError = ref("");
const healthLoading = ref(false);
let healthController: AbortController | null = null;
let dashboardRequestId = 0;
let dashboardAbortController: AbortController | null = null;
let runtimeController: AbortController | null = null;

export function pauseBackgroundReads(): void {
  cancelRuntimeRefresh();
  healthController?.abort();
  healthController = null;
  healthLoading.value = false;
}

function cancelRuntimeRefresh(): void {
  runtimeController?.abort();
  runtimeController = null;
}

function dashboardPath(nodeId: string | null, peerId: string | null): string {
  const params = new URLSearchParams({ health: "selected" });
  if (nodeId) params.set("nodeId", nodeId);
  if (peerId) params.set("peerId", peerId);
  return `/api/dashboard?${params}`;
}

function dispatchDashboardUpdated(dashboard: DashboardResponse, updatedAt: number): void {
  window.dispatchEvent(new CustomEvent("birdbox:dashboard-updated", { detail: { dashboard, updatedAt } }));
}

function dispatchDashboardLoading(loading: boolean): void {
  window.dispatchEvent(new CustomEvent("birdbox:dashboard-loading", { detail: { loading } }));
}

// A local edit or mutation receipt may replace data without inspecting BIRD.
// Only completed dashboard/runtime reads advance the observation time.
export function setDashboardSnapshot(dashboard: DashboardResponse, updatedAt = dashboardUpdatedAt.value ?? Date.now()): void {
  cancelRuntimeRefresh();
  dashboardState.value = dashboard;
  dashboardUpdatedAt.value = updatedAt;
  dispatchDashboardUpdated(dashboard, updatedAt);
}

export function updateDashboardEvents(events: DashboardResponse["events"]): void {
  // A preview and a runtime read can finish in either order.
  if (dashboardState.value) dashboardState.value = { ...dashboardState.value, events };
}

export function setDashboardLoading(loading: boolean): void {
  dashboardLoading.value = loading;
  dispatchDashboardLoading(loading);
}

export function clearDashboard(): void {
  dashboardRequestId += 1;
  dashboardLoadGeneration.value += 1;
  pauseBackgroundReads();
  inventoryChanged.value = false;
  selectionLost.value = false;
  selectionLock.value = null;
  healthError.value = "";
  dashboardAbortController?.abort();
  dashboardAbortController = null;
  dashboardState.value = null;
  dashboardUpdatedAt.value = null;
  setDashboardLoading(false);
}

/** Load a candidate for comparison without replacing the edited snapshot. */
export async function readDashboardSnapshot(
  nodeId: string | null, peerId: string | null, signal?: AbortSignal,
): Promise<DashboardResponse> {
  return checkedDashboard(await api<DashboardResponse>(dashboardPath(nodeId, peerId), { signal }));
}

function publishSnapshot(snapshot: DashboardResponse): void {
  inventoryChanged.value = false;
  selectionLost.value = false;
  healthError.value = "";
  setDashboardSnapshot(snapshot, Date.now());
  dashboardLoadGeneration.value += 1;
}

function canSelect(snapshot: DashboardResponse, approval?: symbol | null): boolean {
  const previous = dashboardState.value?.selectedPeer;
  const next = snapshot.selectedPeer;
  if (!selectionLock.value || selectionLock.value === approval || !previous) return true;
  if (isEbgpDashboardPeer(next) && next.id === previous.id && next.nodeId === previous.nodeId) return true;
  // A dashboard fetch may fall back to another Peer after concurrent removal.
  // Preserve the old editor and block application until the operator decides.
  inventoryChanged.value = true;
  selectionLost.value = !snapshot.inventory.peers.some(peer => peer.id === previous.id
    && peer.nodeId === previous.nodeId && !peer.managedBy);
  return false;
}

export function adoptDashboardSnapshot(snapshot: DashboardResponse, expectedGeneration: number): boolean {
  const current = dashboardState.value;
  if (!current || dashboardLoading.value || dashboardLoadGeneration.value !== expectedGeneration
    || snapshot.inventoryRevision == null || (current.inventoryRevision ?? 0) > snapshot.inventoryRevision) return false;
  checkedDashboard(snapshot);
  if (!canSelect(snapshot)) return false;
  pauseBackgroundReads();
  publishSnapshot(snapshot);
  if (snapshot.healthScope === "selected") void refreshOtherNodeHealth();
  return true;
}

export async function loadDashboard(
  nodeId: string | null = null, peerId: string | null = null, approval?: symbol | null,
): Promise<DashboardResponse | null> {
  const requestId = ++dashboardRequestId;
  pauseBackgroundReads();
  dashboardAbortController?.abort();
  const controller = new AbortController();
  dashboardAbortController = controller;
  setDashboardLoading(true);
  try {
    const dashboard = await readDashboardSnapshot(nodeId, peerId, controller.signal);
    if (requestId !== dashboardRequestId || !canSelect(dashboard, approval)) return null;
    publishSnapshot(dashboard);
    return dashboard;
  } catch (error) {
    if (controller.signal.aborted || requestId !== dashboardRequestId) return null;
    throw error;
  } finally {
    if (requestId === dashboardRequestId) {
      dashboardAbortController = null;
      setDashboardLoading(false);
      if (dashboardState.value?.healthScope === "selected") void refreshOtherNodeHealth();
    }
  }
}

/** Enrich the open snapshot without resetting an editor, aborting an active
 * session read, or moving its last-updated time. Discard stale revisions. */
export async function refreshOtherNodeHealth(includeSelected = false): Promise<void> {
  const initial = dashboardState.value;
  const exclude = initial?.node?.id;
  if (!initial || !exclude || (!includeSelected && initial.inventory.nodes.length < 2) || dashboardLoading.value
    || healthController || inventoryChanged.value) return;
  const controller = new AbortController();
  healthController = controller;
  healthLoading.value = true;
  try {
    const path = includeSelected ? "/api/nodes/health" : "/api/nodes/health?exclude=" + encodeURIComponent(exclude);
    const result = await api<NodeHealthResponse>(path, {
      signal: controller.signal,
    });
    const current = dashboardState.value;
    if (controller.signal.aborted || current?.node?.id !== exclude
      || current.inventoryRevision !== initial.inventoryRevision) return;
    checkNodeHealth(result);
    if (result.inventoryRevision !== current.inventoryRevision) {
      inventoryChanged.value = true;
      return;
    }
    const selected = current.health.nodeStatuses?.find(node => node.nodeId === exclude);
    const index = new Map(result.nodeStatuses.map(node => [node.nodeId, node]));
    if (selected && !includeSelected) index.set(exclude, selected);
    if (includeSelected && result.nodeStatuses.some(node => !Number.isSafeInteger(node.activeSessions)
      || !Number.isSafeInteger(node.normalSessions) || node.normalSessions < 0 || node.normalSessions > node.activeSessions)) {
      throw new Error("节点会话计数未获取，请重试。");
    }
    const all = current.inventory.nodes.map(node => index.get(node.id)).filter(node => node !== undefined);
    if (all.length !== current.inventory.nodes.length) throw new Error("节点健康信息不完整");
    dashboardState.value = { ...current, healthScope: undefined, health: aggregateHealth(all) };
    healthError.value = "";
  } catch (error) {
    if (!controller.signal.aborted) {
      healthError.value = error instanceof Error ? error.message : "其他节点状态加载失败";
    }
  } finally {
    if (healthController === controller) {
      healthLoading.value = false;
      healthController = null;
    }
  }
}

export async function refreshDashboardRuntime(): Promise<DashboardResponse | null> {
  const current = dashboardState.value;
  const nodeId = current?.node?.id;
  if (!current || !nodeId || runtimeController || dashboardLoading.value) return null;
  const controller = new AbortController();
  runtimeController = controller;
  try {
    const response = await api<DashboardRuntimeResponse>(`/api/nodes/${encodeURIComponent(nodeId)}/runtime`, {
      signal: controller.signal,
    });
    const latest = dashboardState.value;
    if (controller.signal.aborted || latest?.node?.id !== nodeId) return null;
    checkRuntime(response, nodeId);
    if (response.inventoryRevision != null && latest.inventoryRevision !== response.inventoryRevision) {
      inventoryChanged.value = true;
      return null;
    }
    const next = runtimeDashboardSnapshot(latest, response);
    if (next === latest) return null;
    // A concurrent preview refreshed the event log after this read started.
    if (current.events !== latest.events) next.events = latest.events;
    runtimeController = null;
    setDashboardSnapshot(next, Date.now());
    return next;
  } catch (error) {
    if (controller.signal.aborted || dashboardState.value?.node?.id !== nodeId) return null;
    throw error;
  } finally {
    if (runtimeController === controller) runtimeController = null;
  }
}

export function setSessionProtocolEnabled(sessionId: string, enabled: boolean): void {
  const current = dashboardState.value;
  if (!current) return;
  const next = sessionProtocolEnabledSnapshot(current, sessionId, enabled);
  if (next !== current) setDashboardSnapshot(next);
}

export function useDashboardStore() {
  return {
    dashboard: dashboardState,
    inventoryChanged, selectionLost, selectionLock, healthLoading, healthError,
    loading: dashboardLoading,
    updatedAt: dashboardUpdatedAt,
    loadGeneration: dashboardLoadGeneration,
  };
}
