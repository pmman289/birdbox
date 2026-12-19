import { ref, shallowRef } from "vue";

import type { DashboardResponse, DashboardRuntimeResponse } from "@birdbox/contracts/api";

import { api } from "../shared/api-client";
import { runtimeDashboardSnapshot, sessionProtocolEnabledSnapshot } from "./session-control-state";

const dashboardState = shallowRef<DashboardResponse | null>(null);
const dashboardLoading = ref(false);
const dashboardUpdatedAt = ref<number | null>(null);
const dashboardLoadGeneration = ref(0);
let dashboardRequestId = 0;
let dashboardAbortController: AbortController | null = null;
let runtimeController: AbortController | null = null;

function cancelRuntimeRefresh(): void {
  runtimeController?.abort();
  runtimeController = null;
}

function dashboardPath(nodeId: string | null, peerId: string | null): string {
  const params = new URLSearchParams();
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

export function setDashboardSnapshot(dashboard: DashboardResponse, updatedAt = Date.now()): void {
  cancelRuntimeRefresh();
  dashboardState.value = dashboard;
  dashboardUpdatedAt.value = updatedAt;
  dispatchDashboardUpdated(dashboard, updatedAt);
}

export function setDashboardLoading(loading: boolean): void {
  dashboardLoading.value = loading;
  dispatchDashboardLoading(loading);
}

export function clearDashboard(): void {
  dashboardRequestId += 1;
  cancelRuntimeRefresh();
  dashboardAbortController?.abort();
  dashboardAbortController = null;
  dashboardState.value = null;
  dashboardUpdatedAt.value = null;
  setDashboardLoading(false);
}

export async function loadDashboard(nodeId: string | null = null, peerId: string | null = null): Promise<DashboardResponse | null> {
  const requestId = ++dashboardRequestId;
  cancelRuntimeRefresh();
  dashboardAbortController?.abort();
  const controller = new AbortController();
  dashboardAbortController = controller;
  setDashboardLoading(true);
  try {
    const dashboard = await api<DashboardResponse>(dashboardPath(nodeId, peerId), { signal: controller.signal });
    if (requestId !== dashboardRequestId) return null;
    setDashboardSnapshot(dashboard);
    dashboardLoadGeneration.value += 1;
    return dashboard;
  } catch (error) {
    if (controller.signal.aborted || requestId !== dashboardRequestId) return null;
    throw error;
  } finally {
    if (requestId === dashboardRequestId) {
      dashboardAbortController = null;
      setDashboardLoading(false);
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
    if (controller.signal.aborted || dashboardState.value !== current) return null;
    const next = runtimeDashboardSnapshot(current, response);
    if (next === current) return null;
    runtimeController = null;
    setDashboardSnapshot(next);
    return next;
  } catch (error) {
    if (controller.signal.aborted || dashboardState.value !== current) return null;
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
    loading: dashboardLoading,
    updatedAt: dashboardUpdatedAt,
    loadGeneration: dashboardLoadGeneration,
  };
}
