<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onBeforeUnmount, onMounted, ref, shallowReactive, watch } from "vue";
import type { DashboardRuntimeResponse, NodeRuntime } from "@birdbox/contracts/api";
import type { BgpSession } from "@birdbox/contracts/inventory";
import { summarizeNodeHealth } from "@birdbox/contracts/dashboard-health";
import { appliedSession, endpointStatus } from "../ibgp/use-ibgp-runtime";
import FormHeader from "../shared/FormHeader.vue";
import type { IbgpFocus } from "../shared/events";
import { api } from "../shared/api-client";
import { useDashboardStore } from "./dashboard-store";

const props = defineProps<{ nodeId: string; sessionId?: string }>();
const emit = defineEmits<{ close: []; ibgp: [target: IbgpFocus]; session: [nodeId: string, peerId: string] }>();
const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const selected = ref(props.sessionId);
const inventory = computed(() => dashboard.value?.inventory);
const source = computed(() => inventory.value?.nodes.find(node => node.id === props.nodeId));
const sessions = computed(() => inventory.value?.sessions.filter(session => session.nodeId === props.nodeId && session.enabled) ?? []);
const session = computed(() => sessions.value.find(item => item.id === selected.value));
const domain = computed(() => inventory.value?.ibgpDomains.find(item => item.id === session.value?.managedBy?.domainId));
const pair = computed(() => domain.value?.adjacencies.find(edge => edge.id === session.value?.managedBy?.adjacencyId));
const internal = computed(() => session.value?.sessionType === "ibgp" || !!session.value?.managedBy);
const endpoints = computed(() => {
  const item = session.value;
  if (!item) return [];
  if (!internal.value) return [item];
  if (!domain.value || !pair.value) return [];
  const result = (["left", "right"] as const).map(side =>
    appliedSession(domain.value!.id, pair.value!, inventory.value!.sessions, side)).filter((entry): entry is BgpSession => !!entry);
  return result.some(entry => entry.id === item.id) ? result : [];
});

interface Read { pending: boolean; runtime?: NodeRuntime; error?: string }
const reads = shallowReactive(new Map<string, Read>());
const waiting = computed(() => [...reads.values()].some(row => row.pending));
const failures = computed(() => {
  const runtime = reads.get(props.nodeId)?.runtime;
  if (!runtime || !source.value) return;
  const ids = new Set(summarizeNodeHealth(source.value, sessions.value, runtime).abnormalSessionIds);
  return sessions.value.filter(item => ids.has(item.id));
});
const cards = computed(() => endpoints.value.map(item => {
  const reading = reads.get(item.nodeId);
  const protocol = reading?.runtime?.protocols.find(entry => entry.name === item.protocolName);
  return {
    item, node: inventory.value?.nodes.find(node => node.id === item.nodeId),
    peer: inventory.value?.peers.find(peer => peer.id === item.peerId && peer.nodeId === item.nodeId),
    protocol, reading, status: endpointStatus(item, pair.value?.enabled ?? true, reading),
  };
}));
let controller: AbortController | undefined;
function refresh() {
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  const revision = dashboard.value?.inventoryRevision;
  reads.clear();
  for (const id of new Set([props.nodeId, ...endpoints.value.map(item => item.nodeId)])) {
    reads.set(id, { pending: true });
    void api<DashboardRuntimeResponse>(`/api/nodes/${encodeURIComponent(id)}/runtime`, { signal }).then(data => {
      if (signal.aborted) return;
      const runtime = data.runtime;
      if (runtime?.nodeId !== id || !Array.isArray(runtime.protocols) || !runtime.reachable || !runtime.bird2 || runtime.error
        || (revision != null && data.inventoryRevision !== revision)) throw new Error();
      reads.set(id, { pending: false, runtime });
    }).catch(() => {
      if (!signal.aborted) reads.set(id, { pending: false, error: "运行态未获取或库存版本已变化，请刷新核对。" });
    });
  }
}
function close() {
  controller?.abort();
  closeDialog(dialog.value, () => emit("close"));
}
function locate() {
  const item = session.value;
  if (!item) return;
  controller?.abort();
  if (internal.value && domain.value && pair.value) {
    const target = { nodeId: item.nodeId, sessionId: item.id, domainId: domain.value.id, adjacencyId: pair.value.id };
    closeDialog(dialog.value, () => emit("ibgp", target));
  } else if (!internal.value) {
    closeDialog(dialog.value, () => emit("session", item.nodeId, item.peerId));
  }
}
watch([selected, () => dashboard.value?.inventoryRevision], refresh, { immediate: true });
onMounted(() => showDialog(dialog.value));
onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <dialog ref="dialog" class="editor-dialog form-dialog health-inspection" aria-labelledby="healthInspectionTitle"
    @cancel.prevent="close">
    <FormHeader title-id="healthInspectionTitle" icon="network" :title="!selected ? '异常分布' : internal ? 'iBGP 双端状态' : 'eBGP 会话状态'"
      @close="close">
      {{ source?.name || nodeId }} · 只读核对，保留当前草稿
    </FormHeader>
    <div class="form-body">
      <template v-if="!selected">
        <p v-if="waiting" role="status">正在读取节点会话…</p>
        <p v-else-if="!failures" role="alert">未获取会话状态，请刷新核对。</p>
        <p v-else-if="!failures.length">本次读取中没有异常会话。</p>
        <button v-for="item of failures" :key="item.id" type="button" class="secondary-button"
          @click="selected = item.id">{{ item.protocolName }} · {{ item.managedBy || item.sessionType === 'ibgp' ? '查看 iBGP 双端' : '查看 eBGP 会话' }}</button>
      </template>
      <p v-else-if="!cards.length" role="alert">当前库存无法定位此会话或连接，请刷新节点信息。</p>
      <template v-else>
        <strong v-if="domain && pair">{{ domain.name }} · {{ pair.id }}</strong>
        <p v-if="internal && cards.length !== 2" role="alert">另一端不在已核实的连接中。</p>
        <section v-for="{ item, node, peer, protocol, reading, status } in cards" :key="item.id"
          :class="{ origin: item.id === selected }">
          <strong>{{ node?.name || item.nodeId }} · {{ item.protocolName }}</strong>
          <p><span v-if="item.id === selected">告警端 · </span>{{ status.label }}</p>
          <p v-if="reading?.error" role="alert">{{ reading.error }}</p>
          <p>本机端口 {{ item.localPort }} · 对端 {{ peer?.name || item.peerId }} · 端口 {{ peer?.port ?? '未获取' }}</p>
          <p>导入 {{ protocol?.imported ?? '未获取' }} · 导出 {{ protocol?.exported ?? '未获取' }}</p>
        </section>
      </template>
    </div>
    <div class="dialog-actions form-footer">
      <button v-if="!sessionId && selected" type="button" class="secondary-button" @click="selected = undefined">返回分布</button>
      <button type="button" class="secondary-button" :disabled="waiting" @click="refresh">刷新状态</button>
      <button v-if="cards.length" type="button" class="primary-button" @click="locate">{{ internal ? '定位到此连接' : '定位到此会话' }}</button>
    </div>
  </dialog>
</template>

<style scoped>
.health-inspection { --form-width: 560px; overflow-wrap: anywhere; }
.health-inspection .form-body { display: grid; gap: 10px; font-size: 14px; }
.health-inspection section { padding: 12px; border: 1px solid var(--line); border-radius: var(--control-radius); }
.health-inspection .origin { background: var(--amber-soft); border-color: var(--amber); }
.health-inspection p { margin: 6px 0 0; line-height: 1.5; font-size: 13px; }
.health-inspection p[role=alert] { color: var(--red); }
</style>
