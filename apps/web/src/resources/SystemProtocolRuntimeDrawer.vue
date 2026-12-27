<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { SystemProtocolKind, SystemProtocolRuntimeResponse } from "@birdbox/contracts/api";
import type { AddressFamily } from "@birdbox/contracts/inventory";
import { resourceAppliesToNode } from "@birdbox/contracts/resource-scope";
import { useDashboardStore } from "../dashboard/dashboard-store";
import RuntimeHeader from "./RuntimeHeader.vue";
import RuntimeRoutes from "./RuntimeRoutes.vue";
import { runtimeLabels, runtimePath, useRuntimeQuery, useRuntimeStatus } from "./use-runtime-read";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const id = ref("");
const kind = ref<SystemProtocolKind>("directs");
const nodeId = ref("");
const family = ref<AddressFamily>("ipv4");
const direction = ref<"import" | "export">("import");
const title = computed(() => kind.value === "directs" ? "Direct" : "Kernel");
const resource = computed(() => (kind.value === "directs" ? dashboard.value?.inventory.directProtocols
  : dashboard.value?.inventory.kernelProtocols)?.find(item => item.id === id.value));
const nodes = computed(() => dashboard.value?.inventory.nodes.filter(node =>
  resource.value && ("nodeId" in resource.value ? resource.value.nodeId === node.id : resourceAppliesToNode(resource.value, node.id))) ?? []);
const base = () => `/api/${kind.value}/${encodeURIComponent(id.value)}`;
const { data: runtime, loading, error, refresh, reset } = useRuntimeStatus<SystemProtocolRuntimeResponse>(base);
const { data: routes, loading: routeLoading, error: routeError, load, target, reset: clearRoutes } =
  useRuntimeQuery(dialog, () => runtimePath(base(), { nodeId: nodeId.value, family: family.value, direction: direction.value }));

function close() {
  reset();
  clearRoutes();
  dialog.value?.close();
}
function open(event: WindowEventMap["birdbox:system-runtime-open"]) {
  close();
  kind.value = event.detail.kind;
  id.value = event.detail.id;
  target.value = "";
  direction.value = kind.value === "kernels" ? "export" : "import";
  nodeId.value = nodes.value[0]?.id ?? "";
  family.value = resource.value?.ipv4 ? "ipv4" : "ipv6";
  dialog.value?.showModal();
  void refresh();
  load();
}

onMounted(() => window.addEventListener("birdbox:system-runtime-open", open));
onBeforeUnmount(() => window.removeEventListener("birdbox:system-runtime-open", open));
</script>

<template>
  <dialog id="systemProtocolRuntimeDialog" ref="dialog" class="editor-dialog protocol-editor protocol-runtime system-runtime-dialog"
    aria-labelledby="systemRuntimeTitle" @cancel.prevent="close">
    <RuntimeHeader title-id="systemRuntimeTitle" :icon="kind === 'directs' ? 'direct' : 'inventory'" :protocol="title"
      :kind="kind" :resource-id="id" :name="resource?.label" :loading="loading" :error="error" :stale="!!runtime"
      @close="close" @refresh="refresh">{{ resource?.name }} · 检查实际协议状态及路由</RuntimeHeader>
    <div class="protocol-runtime-content system-runtime-content">
      <section v-for="node in runtime?.nodes ?? []" :key="node.nodeId" class="protocol-runtime-card">
        <h3>{{ nodes.find(n => n.id === node.nodeId)?.name ?? node.nodeId }}</h3>
        <p>检查时间：{{ new Date(node.lastCheckedAt).toLocaleString() }}</p>
        <article v-for="instance in node.protocols" :key="instance.name">
          <h4>{{ instance.name }} · {{ runtimeLabels[instance.state] }}</h4>
          <p v-if="instance.error" role="alert">{{ instance.error }}</p>
          <p>导入 {{ instance.imported ?? '未知' }} 条 · 导出 {{ instance.exported ?? '未知' }} 条</p>
          <details><summary>原始协议详情</summary><pre>{{ instance.raw || '无可用详情' }}</pre></details>
        </article>
      </section>
      <div class="protocol-runtime-section-title">
        <h3>{{ kind === 'directs' ? '该协议学习的直连路由' : 'Kernel 导入 / 导出路由' }}</h3>
        <p v-if="dashboard?.simulated && kind === 'kernels'" class="protocol-notice">模拟路由仅用于核对表与前缀，未执行自定义过滤器或写入 Linux 路由表。</p>
        <p class="protocol-help">{{ kind === 'directs' ? '这里只显示该 Direct 产生的 BIRD 路由。向 Linux 或其它协议发布由相应的导出策略控制。' : '导出查询显示 BIRD 当前可导出给 Kernel 的路由。确认内核实际安装结果还需检查节点 Linux 路由表。' }}</p>
      </div>
      <p v-if="!nodes.length" role="status">当前作用域没有可查询的节点。</p>
      <form v-else class="protocol-route-query system-route-controls" @submit.prevent="load">
        <label>节点<select v-model="nodeId" aria-label="协议路由节点">
          <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }}</option>
        </select></label>
        <label>地址族<select v-model="family" aria-label="协议路由地址族">
          <option v-if="resource?.ipv4" value="ipv4">IPv4</option>
          <option v-if="resource?.ipv6" value="ipv6">IPv6</option>
        </select></label>
        <label v-if="kind === 'kernels'">方向<select v-model="direction" aria-label="Kernel 路由方向">
          <option value="import">Linux → BIRD</option>
          <option value="export">BIRD → Linux</option>
        </select></label>
        <label>目标 IP（可选）<input v-model="target" aria-label="协议路由目标 IP" :placeholder="family === 'ipv4' ? '例如 192.0.2.1' : '例如 2001:db8::1'"></label>
        <button class="primary-button" type="submit" :disabled="routeLoading">{{ routeLoading ? '查询中…' : '查询路由' }}</button>
      </form>
      <RuntimeRoutes :result="routes" :loading="routeLoading" :error="routeError" empty="暂无匹配路由，请检查协议状态、接口、地址族及同步方向策略。" />
    </div>
  </dialog>
</template>
