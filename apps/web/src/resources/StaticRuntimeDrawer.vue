<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { StaticRuntimeResponse } from "@birdbox/contracts/api";
import { useDashboardStore } from "../dashboard/dashboard-store";
import RuntimeHeader from "./RuntimeHeader.vue";
import RuntimeRoutes from "./RuntimeRoutes.vue";
import { runtimeLabels, runtimePath, useRuntimeQuery, useRuntimeStatus } from "./use-runtime-read";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const id = ref("");
const resource = computed(() => dashboard.value?.inventory.staticProtocols.find(item => item.id === id.value));
const node = computed(() => dashboard.value?.inventory.nodes.find(item => item.id === resource.value?.nodeId));
const base = () => `/api/statics/${encodeURIComponent(id.value)}`;
const { data: runtime, loading, error, refresh, reset } = useRuntimeStatus<StaticRuntimeResponse>(base);
const { data: routes, loading: routeLoading, error: routeError, load, target, reset: clearRoutes } =
  useRuntimeQuery(dialog, () => runtimePath(base(), {}));

function close() {
  reset();
  clearRoutes();
  dialog.value?.close();
}
function open(event: WindowEventMap["birdbox:static-runtime-open"]) {
  close();
  id.value = event.detail.id;
  target.value = "";
  dialog.value?.showModal();
  void refresh();
  load();
}

onMounted(() => window.addEventListener("birdbox:static-runtime-open", open));
onBeforeUnmount(() => window.removeEventListener("birdbox:static-runtime-open", open));
</script>

<template>
  <dialog ref="dialog" id="staticRuntimeDialog" class="editor-dialog static-runtime protocol-runtime protocol-editor"
    aria-labelledby="staticRuntimeTitle" @cancel.prevent="close">
    <RuntimeHeader title-id="staticRuntimeTitle" icon="routes" protocol="Static" kind="statics" :resource-id="id"
      :name="resource?.label" :loading="loading" :error="error" :stale="!!runtime" @close="close" @refresh="refresh">
      {{ node?.name }} · {{ runtime?.table ?? resource?.table?.name }}
    </RuntimeHeader>
    <div class="protocol-runtime-content">
      <section v-if="runtime" class="static-runtime-status protocol-runtime-card">
        <h3>{{ runtimeLabels[runtime.state] }}</h3>
        <p>检查时间：{{ new Date(runtime.lastCheckedAt).toLocaleString() }}</p>
        <p v-if="runtime.error" role="alert">{{ runtime.error }}</p>
        <p>导入 BIRD 表：{{ runtime.imported ?? '未知' }} 条</p>
        <details><summary>原始协议详情</summary><pre>{{ runtime.raw || '无可用详情' }}</pre></details>
      </section>
      <div class="protocol-runtime-section-title">
        <h3>该 Static 产生的路由</h3>
        <p>显示当前 BIRD 表中该协议产生的路由。请通过 Kernel 协议确认是否已写入系统内核。</p>
      </div>
      <form class="protocol-route-query static-runtime-actions" @submit.prevent="load">
        <label>目标 IP（可选）<input v-model="target" placeholder="查询匹配目标 IP 的路由" aria-label="Static 路由目标 IP"></label>
        <button class="primary-button" :disabled="routeLoading" type="submit">{{ routeLoading ? '查询中…' : '查询路由' }}</button>
      </form>
      <RuntimeRoutes :result="routes" :loading="routeLoading" :error="routeError" route-class="static-runtime-route"
        empty="暂无匹配路由。若协议已启用，请检查下一跳可达性、BFD、链路状态及 Import 策略。" />
    </div>
  </dialog>
</template>
