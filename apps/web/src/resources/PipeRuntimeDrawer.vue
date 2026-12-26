<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { PipeRoutesResponse, PipeRuntimeResponse } from "@birdbox/contracts/api";
import { resourceAppliesToNode } from "@birdbox/contracts/resource-scope";
import { useDashboardStore } from "../dashboard/dashboard-store";
import RuntimeHeader from "./RuntimeHeader.vue";
import RuntimeRoutes from "./RuntimeRoutes.vue";
import { runtimeLabels, runtimePath, useRuntimeQuery, useRuntimeStatus } from "./use-runtime-read";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const id = ref("");
const nodeId = ref("");
const side = ref<"primary" | "peer">("primary");
const resource = computed(() => dashboard.value?.inventory.pipeProtocols?.find(p => p.id === id.value));
const nodes = computed(() => dashboard.value?.inventory.nodes.filter(n => resource.value && resourceAppliesToNode(resource.value, n.id)) ?? []);
const base = () => `/api/pipes/${encodeURIComponent(id.value)}`;
const { data: runtime, loading, error, refresh, reset } = useRuntimeStatus<PipeRuntimeResponse>(base);
const { data: routes, loading: routeLoading, error: routeError, load, target, reset: clearRoutes } =
  useRuntimeQuery<PipeRoutesResponse>(dialog, () => runtimePath(base(), { nodeId: nodeId.value, side: side.value }));

function close() {
  reset();
  clearRoutes();
  dialog.value?.close();
}
function open(event: WindowEventMap["birdbox:pipe-runtime-open"]) {
  close();
  id.value = event.detail.id;
  nodeId.value = nodes.value[0]?.id ?? "";
  side.value = "primary";
  target.value = "";
  dialog.value?.showModal();
  void refresh();
  load();
}

onMounted(() => window.addEventListener("birdbox:pipe-runtime-open", open));
onBeforeUnmount(() => window.removeEventListener("birdbox:pipe-runtime-open", open));
</script>

<template>
  <dialog ref="dialog" id="pipeRuntimeDialog" class="editor-dialog pipe-runtime protocol-runtime protocol-editor"
    aria-labelledby="pipeRuntimeTitle" @cancel.prevent="close">
    <RuntimeHeader title-id="pipeRuntimeTitle" icon="transfer" protocol="Pipe" kind="pipes" :resource-id="id"
      :name="resource?.label" :loading="loading" :error="error" :stale="!!runtime" @close="close" @refresh="refresh">
      {{ resource?.table.name }} ⇄ {{ resource?.peerTable.name }}
    </RuntimeHeader>
    <div class="protocol-runtime-content">
      <p v-if="runtime">检查时间：{{ new Date(runtime.lastCheckedAt).toLocaleString() }}</p>
      <section v-for="item in runtime?.nodes ?? []" :key="item.nodeId" class="pipe-runtime-node protocol-runtime-card">
        <h3>{{ nodes.find(n => n.id === item.nodeId)?.name ?? item.nodeId }} · {{ runtimeLabels[item.state] }}</h3>
        <p v-if="item.error" role="alert">{{ item.error }}</p>
        <p>主表 → 对端表：{{ item.primary.exported ?? '未知' }} 条 · 对端表 → 主表：{{ item.primary.imported ?? '未知' }} 条</p>
        <details><summary>原始协议详情</summary><pre>{{ item.raw || '无可用详情' }}</pre></details>
      </section>
      <div class="protocol-runtime-section-title">
        <h3>两侧路由表</h3>
        <p>表中路由保留原协议来源。请结合协议统计判断传递结果。</p>
      </div>
      <p v-if="!nodes.length" role="status">当前作用域没有可查询的节点。</p>
      <form v-else class="protocol-route-query pipe-route-controls" @submit.prevent="load">
        <label>节点<select v-model="nodeId" aria-label="路由节点">
          <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }}</option>
        </select></label>
        <label>路由表<select v-model="side" aria-label="路由表侧">
          <option value="primary">主表 · {{ resource?.table.name }}</option>
          <option value="peer">对端表 · {{ resource?.peerTable.name }}</option>
        </select></label>
        <label>目标 IP（可选）<input v-model="target" placeholder="查询匹配目标 IP 的路由" aria-label="路由目标 IP"></label>
        <button class="primary-button" :disabled="routeLoading" type="submit">{{ routeLoading ? '查询中…' : '查询路由' }}</button>
      </form>
      <RuntimeRoutes :result="routes" :loading="routeLoading" :error="routeError" route-class="pipe-route" empty="该表暂无匹配路由。" />
    </div>
  </dialog>
</template>
