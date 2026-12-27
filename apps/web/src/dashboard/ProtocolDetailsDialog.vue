<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import type { DashboardPeer, ProtocolDetailsResponse } from "@birdbox/contracts/api";

import UiIcon from "../shared/UiIcon.vue";
import { useLatestRead } from "../shared/use-latest-read";
import { api } from "../shared/api-client";
import { useDashboardStore } from "./dashboard-store";
import { protocolPresentation } from "./presentation";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const peerId = ref<string | null>(null);
const peer = computed<DashboardPeer | null>(() => dashboard.value?.peers.find((item) => item.id === peerId.value) ?? null);
const statusLabel = computed(() => peer.value ? protocolPresentation(dashboard.value, peer.value).label : "");
const subtitle = computed(() => peer.value?.session
  ? `${dashboard.value?.node?.name ?? "节点"} · ${peer.value.session.protocolName} · ${peer.value.address}`
  : "");

const { data: result, loading: pending, error: errorMessage, refresh, cancel, reset } = useLatestRead(async signal => {
  const session = peer.value?.session;
  if (!session) throw new Error("会话不存在，请刷新节点。");
  const response = await api<ProtocolDetailsResponse>(
    `/api/sessions/${encodeURIComponent(session.id)}/protocol`, { signal, timeoutMs: 30_000 },
  );
  if (response?.session?.id !== session.id || response.session.protocolName !== session.protocolName) {
    throw new Error("返回的协议与当前会话不一致，请刷新。");
  }
  if (!response.ok) throw new Error(response.error || "无法读取 BIRD 协议详情");
  return response;
});
function load(): void {
  reset();
  void refresh();
}
function open(event: CustomEvent<{ peerId: string }>): void {
  const selectedPeer = dashboard.value?.peers.find(item => item.id === event.detail.peerId);
  if (!selectedPeer?.session) return;
  peerId.value = selectedPeer.id;
  showDialog(dialog.value);
  load();
}
function close(): void {
  cancel();
  closeDialog(dialog.value, () => {
    reset();
    peerId.value = null;
  });
}

onMounted(() => window.addEventListener("birdbox:protocol-details-open", open));
onBeforeUnmount(() => {
  window.removeEventListener("birdbox:protocol-details-open", open);
});
</script>

<template>
  <dialog ref="dialog" class="route-dialog protocol-details-dialog" aria-labelledby="protocolDetailsDialogTitle" @cancel.prevent="close">
    <div class="route-dialog-shell">
      <header class="route-dialog-head">
        <div>
          <h2 id="protocolDetailsDialogTitle">{{ peer?.name ?? "会话" }} 连接详情</h2>
          <span>{{ subtitle }}</span>
        </div>
        <button class="icon-button" type="button" title="关闭" aria-label="关闭协议详情" @click="close"><UiIcon name="close" /></button>
      </header>
      <div class="protocol-details-summary">
        <span>当前状态</span>
        <strong :class="peer?.protocol?.established ? 'up' : 'down'">{{ statusLabel || "未知" }}</strong>
      </div>
      <div class="protocol-details-meta">
        <span>等价查询：<code>birdc -v 'show protocols all "{{ peer?.session?.protocolName ?? "" }}"'</code></span>
        <button class="secondary-button compact-command" type="button" :disabled="pending" @click="load">刷新</button>
      </div>
      <div class="protocol-details-body" aria-live="polite">
        <div v-if="pending" class="route-dialog-state"><div class="route-loading-copy"><i aria-hidden="true"></i><span>正在读取 BIRD 协议详情</span></div></div>
        <div v-else-if="errorMessage" class="route-dialog-state error"><div><p>{{ errorMessage }}</p><button class="secondary-button" type="button" @click="load">重试</button></div></div>
        <pre v-else-if="result" class="protocol-details-output">{{ result.output || "BIRD 未返回协议详情" }}</pre>
        <div v-else class="route-dialog-state">尚未读取协议详情</div>
      </div>
    </div>
  </dialog>
</template>
