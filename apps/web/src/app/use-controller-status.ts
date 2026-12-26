import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import type { AuthStatusResponse } from "@birdbox/contracts/auth";

import { api } from "../shared/api-client";
import { readAuthStatus } from "../auth/auth-status";
import { dispatchToast } from "../shared/events";
import {
  loadDashboard, pauseBackgroundReads, refreshDashboardRuntime, refreshOtherNodeHealth, useDashboardStore,
} from "../dashboard/dashboard-store";
import type { Workspace } from "./navigation";

type Recovery = "idle" | "failed" | "pending";
const runtimeInterval = 3_000;
const healthInterval = 15_000;

export function useControllerStatus(
  active: Ref<Workspace>, busy: () => boolean, expire: (status: AuthStatusResponse) => void,
) {
  const { dashboard, loading, healthLoading, healthError, inventoryChanged, selectionLost, loadGeneration } = useDashboardStore();
  const recovery = ref<Recovery>("idle");
  const dashboardError = ref("");
  const runtimeError = ref("");
  const controllerError = ref("");
  let disposed = false;
  let runtimeTimer: number | undefined;
  let statusTimer: number | undefined;
  let checking = false;
  let runtimePending = false;
  let failures = 0;

  function canRead(): boolean {
    return !disposed && !document.hidden && !loading.value && !busy() && !inventoryChanged.value;
  }

  function resetRuntime(): void {
    runtimeError.value = "";
    failures = 0;
  }
  watch(loadGeneration, () => {
    dashboardError.value = "";
    resetRuntime();
  });

  async function refresh(
    nodeId = dashboard.value?.node?.id ?? null, peerId = dashboard.value?.selectedPeer?.id ?? null,
    approval?: symbol | null,
  ): Promise<boolean> {
    if (disposed) return false;
    try {
      return Boolean(await loadDashboard(nodeId, peerId, approval));
    } catch (error) {
      if (disposed) return false;
      dashboardError.value = error instanceof Error ? error.message : "暂时无法连接控制器";
      dispatchToast(dashboardError.value, "error");
      return false;
    }
  }

  // Schedule from completion. A slow router never creates a queue of ticks.
  function scheduleRuntime(immediate = false): void {
    window.clearTimeout(runtimeTimer);
    if (disposed || document.hidden || runtimePending || active.value !== "sessionWorkspace") return;
    const delay = Math.min(30_000, runtimeInterval * 2 ** failures);
    runtimeTimer = window.setTimeout(() => void runtime(), immediate ? 0 : delay);
  }

  async function runtime(): Promise<void> {
    if (runtimePending) return;
    runtimePending = true;
    try {
      if (canRead() && await refreshDashboardRuntime()) resetRuntime();
    } catch (error) {
      failures = Math.min(4, failures + 1);
      runtimeError.value = error instanceof Error ? error.message : "会话状态暂时不可用";
    } finally {
      runtimePending = false;
      scheduleRuntime();
    }
  }

  async function check(initial = false): Promise<void> {
    if (disposed || checking || document.hidden) return;
    window.clearTimeout(statusTimer);
    checking = true;
    const last = recovery.value;
    try {
      if (!initial) {
        const status = await readAuthStatus();
        if (disposed) return;
        if (!status.authenticated) return expire(status);
      }
      const state = await api<{ status: string; recovery?: Recovery }>("/api/health");
      if (disposed) return;
      if (state?.status !== "ok" || (state.recovery !== undefined && !["idle", "pending", "failed"].includes(state.recovery))) {
        throw new Error("健康检查响应不完整");
      }
      recovery.value = state.recovery ?? "idle";
      controllerError.value = "";
      if (last !== "idle" && recovery.value === "idle" && canRead()) {
        await refresh();
      } else if (!initial && canRead()) {
        void refreshOtherNodeHealth();
        if (active.value !== "sessionWorkspace") void runtime();
      }
    } catch (error) {
      if (!disposed) controllerError.value = error instanceof Error ? error.message : "控制器检查失败";
    } finally {
      checking = false;
      if (!disposed && !document.hidden) statusTimer = window.setTimeout(() => void check(), healthInterval);
    }
  }

  function visibility(): void {
    if (document.hidden) {
      window.clearTimeout(statusTimer);
      window.clearTimeout(runtimeTimer);
      pauseBackgroundReads();
      return;
    }
    void check();
    scheduleRuntime(true);
  }

  watch(active, () => scheduleRuntime(true));
  onMounted(() => {
    document.addEventListener("visibilitychange", visibility);
    void check(true);
    void refresh(null, null).then(() => scheduleRuntime());
  });
  onBeforeUnmount(() => {
    disposed = true;
    window.clearTimeout(runtimeTimer);
    window.clearTimeout(statusTimer);
    document.removeEventListener("visibilitychange", visibility);
    pauseBackgroundReads();
  });

  const warning = computed(() => {
    if (recovery.value !== "idle") return recovery.value === "failed"
      ? "上次部署恢复失败，控制器正在重试。恢复完成前暂时锁定变更。"
      : "控制器正在恢复上一次未完成的部署，变更暂时锁定。";
    if (dashboardError.value) return (dashboard.value ? "刷新失败，显示上一次的数据。" : "无法加载控制器数据。") + dashboardError.value;
    if (selectionLost.value) return "当前 Peer 已移除或不再属于该节点。原草稿已保留，无法向其他 Peer 应用。";
    if (inventoryChanged.value) return "其他操作已更改库存。请刷新并核对变更，再继续编辑。";
    if (controllerError.value) return "无法确认控制器状态，正在重试。" + controllerError.value;
    if (runtimeError.value) return "节点状态可能已过期，正在自动重试。" + runtimeError.value;
    if (healthError.value) return "部分节点状态无法更新。" + healthError.value;
    return "";
  });
  const health = computed(() => {
    if (recovery.value !== "idle") return recovery.value === "failed"
      ? { status: "error", text: "部署恢复失败，正在重试" }
      : { status: "warning", text: "正在恢复中，请等待" };
    if (dashboardError.value || controllerError.value) return { status: "error", text: "控制器异常" };
    const snapshot = dashboard.value;
    if (!snapshot) return { status: "", text: "正在连接" };
    const data = snapshot.health;
    if (!data.totalNodes) return { status: "", text: "暂无受管节点" };
    if (warning.value) return { status: "warning", text: "节点状态待刷新" };
    if (snapshot.healthScope === "selected") {
      return { status: "", text: healthLoading.value ? "正在检查其他节点" : "仅当前节点" };
    }
    return { status: data.status, text: `${data.onlineNodes}/${data.totalNodes} 节点在线 · ${data.normalSessions}/${data.activeSessions} 会话正常` };
  });
  const details = computed(() => {
    const nodes = dashboard.value?.health.nodeStatuses?.map(node => {
      if (node.status === "error") {
        const reason = node.error || (!node.reachable ? "节点不可达" : "BIRD 未运行");
        return `${node.name} · ${reason}`;
      }
      if (node.status === "warning") return `${node.name} · 在线，${node.activeSessions - node.normalSessions} 个会话异常`;
      return node.name + " · 在线" + (node.version ? " · " + node.version : "");
    }) ?? [];
    if (warning.value) nodes.unshift(warning.value);
    return nodes.length ? nodes : [dashboard.value ? "添加节点后，可在这里查看连接状态。" : "正在读取受管节点…"];
  });
  function retry(): void {
    if (controllerError.value || recovery.value !== "idle") void check();
    if (recovery.value === "idle") void refresh();
  }
  return { dashboard, health, details, warning, loading, refresh, retry, dashboardError };
}
