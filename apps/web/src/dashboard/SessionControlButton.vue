<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import UiIcon from "../shared/UiIcon.vue";
import { refreshDashboardRuntime, setSessionProtocolEnabled, useDashboardStore } from "./dashboard-store";
import { isEbgpDashboardPeer } from "./peer-kind";
import { api } from "../shared/api-client";
import { dispatchToast } from "../shared/events";

interface SessionControlResponse {
  sessionId: string;
  protocolName: string;
  nodeId: string;
  enabled: boolean;
}

const { dashboard, loading, inventoryChanged } = useDashboardStore();
const pending = ref(false);
let timer: number | undefined;
let disposed = false;
const peer = computed(() => {
  const selected = dashboard.value?.selectedPeer;
  return isEbgpDashboardPeer(selected) ? selected : null;
});
const session = computed(() => peer.value?.session ?? null);
const manuallyDisabled = computed(() => peer.value?.protocol?.disabled === true);
const label = computed(() => manuallyDisabled.value ? "启动当前会话" : "停止当前会话");
const unavailable = computed(() => {
  if (pending.value || loading.value) return "正在处理，请稍候";
  if (dashboard.value?.inventoryRevision == null) return "未取得库存版本，请刷新后再试";
  if (inventoryChanged.value) return "库存已更新，请刷新后再试";
  if (!session.value) return "请先配置会话";
  if (session.value.enabled === false) return "请先启用配置并应用变更";
  if (!dashboard.value?.runtime.reachable || !dashboard.value.runtime.bird2) return "当前节点的 BIRD 2 不可用";
  return peer.value?.protocol?.configured ? "" : "BIRD 尚未加载此协议";
});

async function control(): Promise<void> {
  const node = dashboard.value?.node;
  const selected = session.value;
  if (!node || !selected || unavailable.value) return;
  const enabled = manuallyDisabled.value;
  const verb = enabled ? "启动" : "停止";
  if (!window.confirm(`临时${verb} ${node.name} 上的 BGP 会话 ${selected.protocolName}？仅改变当前协议运行状态，保留已保存配置和其它会话。`)) return;
  pending.value = true;
  try {
    const result = await api<SessionControlResponse>(`/api/sessions/${encodeURIComponent(selected.id)}/control`, {
      method: "POST",
      body: JSON.stringify({
        action: enabled ? "enable" : "disable",
        inventoryRevision: dashboard.value?.inventoryRevision ?? undefined,
      }),
    });
    if (disposed) return;
    if (result?.nodeId !== node.id || result.sessionId !== selected.id || result.protocolName !== selected.protocolName
      || result.enabled !== enabled) {
      throw new Error("节点回执和所选会话不一致，请刷新后核对运行状态");
    }
    setSessionProtocolEnabled(selected.id, result.enabled);
    dispatchToast("BGP 会话已" + verb, "success");
    window.clearTimeout(timer);
    timer = window.setTimeout(async () => {
      if (document.hidden || dashboard.value?.node?.id !== node.id) return;
      try {
        await refreshDashboardRuntime();
      } catch {
        if (!disposed) dispatchToast("会话操作已完成，运行状态暂时无法确认，请刷新核对。", "error");
      }
    }, 1_500);
  } catch (error) {
    if (!disposed) dispatchToast(error instanceof Error ? error.message : "更新 BGP 会话状态失败", "error");
  } finally {
    pending.value = false;
  }
}
onBeforeUnmount(() => {
  disposed = true;
  window.clearTimeout(timer);
});
</script>

<template>
  <button class="protocol-control" :class="manuallyDisabled ? 'start' : 'stop'" type="button"
    :disabled="!!unavailable" :aria-label="label" :title="unavailable || (manuallyDisabled ? '启动当前选中的 BGP 会话' : '只停止当前选中的 BGP 会话')"
    @click="control">
    <UiIcon :name="manuallyDisabled ? 'start' : 'pause'" :size="15" />
    {{ pending ? "正在处理" : label }}
  </button>
</template>
