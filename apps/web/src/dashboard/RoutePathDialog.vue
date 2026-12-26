<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

import type { RoutePathResponse } from "@birdbox/contracts/api";

import UiIcon from "../shared/UiIcon.vue";
import { useLatestRead } from "../shared/use-latest-read";
import { api } from "../shared/api-client";
import { useDashboardStore } from "./dashboard-store";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const target = ref("");
const node = computed(() => dashboard.value?.node ?? null);
const targetFamily = computed(() => {
  const value = target.value.trim();
  if (value.includes(":")) return "IPv6";
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return "IPv4";
  return "自动识别";
});

const { data: result, loading: pending, error: errorMessage, refresh, reset } = useLatestRead(async signal => {
  const selected = node.value;
  const address = target.value.trim();
  if (!selected || !address) throw new Error("请选择节点并输入目标 IP。");
  const path = `/api/nodes/${encodeURIComponent(selected.id)}/route-path?target=${encodeURIComponent(address)}`;
  const response = await api<RoutePathResponse>(path, { signal, timeoutMs: 30_000 });
  if (response?.node?.id !== selected.id || !Array.isArray(response.routes)) throw new Error("当前节点的路径响应不完整。");
  if (!response.reachable) throw new Error(response.error || "节点当前不可达");
  return response;
});
watch([target, () => node.value?.id], reset, { flush: "sync" });

function close(): void {
  reset();
  dialog.value?.close();
}
function query(): void {
  if (pending.value || !target.value.trim()) return;
  reset();
  void refresh();
}
function open(): void {
  if (!node.value) return;
  reset();
  target.value = "";
  dialog.value?.showModal();
  dialog.value?.querySelector("input")?.focus();
}
function hopKey(address: string | null, interfaceName: string | null, index: number): string {
  return `${address ?? "device"}-${interfaceName ?? ""}-${index}`;
}

onMounted(() => window.addEventListener("birdbox:route-path-open", open));
onBeforeUnmount(() => {
  window.removeEventListener("birdbox:route-path-open", open);
});
</script>

<template>
  <dialog ref="dialog" class="route-dialog route-path-dialog" aria-labelledby="routePathDialogTitle" @cancel.prevent="close">
    <div class="route-dialog-shell">
      <header class="route-dialog-head">
        <div><h2 id="routePathDialogTitle">查询到目标 IP 的路径</h2><span>{{ node?.name ?? "节点" }} · 从当前 BIRD 路由表查询</span></div>
        <button class="icon-button" type="button" title="关闭" aria-label="关闭路径查询" @click="close"><UiIcon name="close" /></button>
      </header>
      <form class="route-path-form" @submit.prevent="query">
        <label class="field full-width"><span class="field-label">目标 IP</span><input v-model="target" type="text" inputmode="url" maxlength="128" placeholder="例如 192.0.2.1 或 2001:db8::1" autocomplete="off" required /><span class="field-hint">地址族：{{ targetFamily }}</span></label>
        <button class="primary-button" type="submit" :disabled="pending || !target.trim()">{{ pending ? "正在查询" : "查询路径" }}</button>
      </form>
      <div class="route-dialog-meta"><span>{{ result ? `${result.routes.length}${result.truncated ? "+" : ""} 条候选路由` : "尚未查询" }}</span><span>{{ result?.table ? `Table ${result.table}` : "-" }}</span></div>
      <div class="route-dialog-body route-path-body" aria-live="polite">
        <div v-if="pending" class="route-dialog-state"><div class="route-loading-copy"><i aria-hidden="true"></i><span>正在读取节点路由表</span></div></div>
        <div v-else-if="errorMessage" class="route-dialog-state error"><div><p>{{ errorMessage }}</p><button class="secondary-button" type="button" @click="query">重试</button></div></div>
        <div v-else-if="result && result.routes.length === 0" class="route-dialog-state">没有找到到达该目标 IP 的路由</div>
        <div v-else-if="!result" class="route-dialog-state">输入目标 IPv4 或 IPv6 地址后查询下一跳。</div>
        <template v-else-if="result">
          <ol class="route-list"><li v-for="route in result.routes" :key="`${route.prefix}:${route.summary}`" class="route-entry route-path-entry"><details open><summary><code class="route-entry-prefix">{{ route.prefix }}</code><span class="route-entry-summary">{{ route.summary }}</span></summary><div class="route-path-hops"><span v-for="(hop, index) in route.nextHops" :key="hopKey(hop.address, hop.interface, index)" class="route-path-hop"><strong>{{ index + 1 }}</strong><code>{{ hop.address ?? "直连接口" }}</code><span v-if="hop.interface">on {{ hop.interface }}</span></span><span v-if="route.nextHops.length === 0" class="field-hint">未解析到下一跳，请展开查看原始路由信息。</span></div><pre>{{ route.details || route.summary }}</pre></details></li></ol>
          <p v-if="result.truncated" class="route-list-notice">候选路由较多，仅显示前 {{ result.limit }} 条。</p>
        </template>
      </div>
    </div>
  </dialog>
</template>
