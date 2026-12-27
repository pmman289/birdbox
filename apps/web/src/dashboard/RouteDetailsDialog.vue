<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import type { AddressFamily } from "@birdbox/contracts/inventory";
import type { DashboardPeer, RouteDetailsResponse } from "@birdbox/contracts/api";

import { useLatestRead } from "../shared/use-latest-read";
import ExportDiagnosis from "./ExportDiagnosis.vue";
import UiIcon from "../shared/UiIcon.vue";
import { enabledFamilies as familiesOf, routeCount } from "./presentation";
import { RoutePages, matchesQuery, maximumRoutePage, routeQuery } from "./route-pages";
import { api } from "../shared/api-client";
import { useDashboardStore } from "./dashboard-store";

type Direction = "import" | "export";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const peerId = ref<string | null>(null);
const family = ref<AddressFamily>("ipv4");
const direction = ref<Direction>("import");
const cache = new RoutePages();
const page = ref(1);
const searchTerm = ref("");
const peer = computed<DashboardPeer | null>(() => dashboard.value?.peers.find((item) => item.id === peerId.value) ?? null);
const enabledFamilies = computed(() => peer.value ? familiesOf(peer.value) : []);
const subtitle = computed(() => peer.value?.session
  ? `${dashboard.value?.node?.name ?? "节点"} · ${peer.value.session.protocolName} · ${peer.value.address}${dashboard.value?.simulated ? " · 模拟数据" : ""}`
  : "");
const { data: result, loading: pending, error: errorMessage, refresh, cancel, reset } = useLatestRead(async signal => {
  const session = peer.value?.session;
  if (!session) throw new Error("会话已移除，请刷新节点。");
  const query = { session, family: family.value, direction: direction.value, page: page.value };
  const path = routeQuery(query);
  const cached = cache.get(path);
  if (cached && matchesQuery(cached, query)) return cached;
  const response = await api<RouteDetailsResponse>(path, { signal, timeoutMs: 30_000 });
  signal.throwIfAborted();
  if (!matchesQuery(response, query)) throw new Error("返回的路由页与当前会话不一致，请刷新。");
  cache.keep(path, response);
  return response;
});
const countLabel = computed(() => {
  if (pending.value) return "正在读取";
  if (errorMessage.value) return "读取失败";
  if (!result.value || !peer.value) return "";
  const count = routeCount(peer.value, family.value, direction.value === "import" ? "imported" : "exported");
  const counter = count === null ? "" : " · 协议统计 " + count.toLocaleString("zh-CN") + " 条";
  return "本页 " + result.value.routes.length + " 条" + counter;
});
const filteredRoutes = computed(() => {
  const term = searchTerm.value.trim().toLowerCase();
  if (!term) return result.value?.routes ?? [];
  return (result.value?.routes ?? []).filter((route) => `${route.prefix}\n${route.summary}\n${route.details}`.toLowerCase().includes(term));
});

function load(force = false): void {
  // Switching back to a cached page must also invalidate in-flight queries.
  reset();
  if (force) cache.clear();
  void refresh();
}

function selectFamily(next: AddressFamily): void {
  if (!enabledFamilies.value.includes(next) || family.value === next) return;
  family.value = next;
  page.value = 1;
  searchTerm.value = "";
  load();
}

function selectDirection(next: Direction): void {
  if (direction.value === next) return;
  direction.value = next;
  page.value = 1;
  searchTerm.value = "";
  load();
}

function selectPage(next: number): void {
  if (next < 1 || next > maximumRoutePage || pending.value || (next > page.value && !result.value?.truncated)) return;
  page.value = next;
  load();
}

function open(event: CustomEvent<{ peerId: string }>): void {
  const selectedPeer = dashboard.value?.peers.find((item) => item.id === event.detail.peerId);
  const families = selectedPeer ? familiesOf(selectedPeer) : [];
  if (!selectedPeer?.session || !families.length) return;
  cache.clear();
  peerId.value = selectedPeer.id;
  family.value = families[0] ?? "ipv4";
  direction.value = "import";
  page.value = 1;
  searchTerm.value = "";
  showDialog(dialog.value);
  load();
}

function close(): void {
  cancel();
  closeDialog(dialog.value, () => {
    reset();
    cache.clear();
    peerId.value = null;
  });
}

onMounted(() => window.addEventListener("birdbox:routes-open", open));
onBeforeUnmount(() => {
  window.removeEventListener("birdbox:routes-open", open);
  cache.clear();
});
</script>

<template>
  <dialog ref="dialog" class="route-dialog" aria-labelledby="routeDialogTitle" @cancel.prevent="close">
    <div class="route-dialog-shell">
      <header class="route-dialog-head"><div><h2 id="routeDialogTitle">{{ peer?.name ?? "会话" }} 路由</h2><span>{{ subtitle }}</span></div><button class="icon-button" type="button" title="关闭" aria-label="关闭路由详情" @click="close"><UiIcon name="close" /></button></header>
      <div class="route-dialog-toolbar">
        <div class="route-segmented" role="group" aria-label="路由地址族"><button v-for="item in (['ipv4', 'ipv6'] as const)" :key="item" type="button" :class="{ active: family === item }" :disabled="!enabledFamilies.includes(item)" :aria-pressed="family === item" @click="selectFamily(item)">{{ item === "ipv4" ? "IPv4" : "IPv6" }}</button></div>
        <div class="route-segmented" role="group" aria-label="路由方向"><button type="button" :class="{ active: direction === 'import' }" :aria-pressed="direction === 'import'" @click="selectDirection('import')">导入</button><button type="button" :class="{ active: direction === 'export' }" :aria-pressed="direction === 'export'" @click="selectDirection('export')">导出</button></div>
        <button type="button" class="secondary-button compact-command" :disabled="pending" @click="load(true)">
          <UiIcon name="refresh" :size="15" />刷新路由
        </button>
      </div>
      <div class="route-dialog-meta"><span role="status">{{ countLabel }}</span><span>{{ result?.table ? `Table ${result.table}` : "-" }}</span></div>
      <nav v-if="result || pending || page > 1" class="route-dialog-pagination" aria-label="路由分页"><button class="secondary-button" type="button" :disabled="pending || page <= 1" @click="selectPage(page - 1)">上一页</button><span>第 {{ page }} 页</span><button class="secondary-button" type="button" :disabled="pending || !result?.truncated || page >= maximumRoutePage" @click="selectPage(page + 1)">下一页</button></nav>
      <div v-if="result && result.routes.length" class="route-dialog-search"><label>搜索当前页路由<input v-model="searchTerm" type="search" placeholder="前缀、下一跳或属性" aria-label="搜索当前页路由"></label><span>{{ filteredRoutes.length }} / {{ result.routes.length }} 条匹配</span></div>
      <div class="route-dialog-body" aria-live="polite">
        <div v-if="pending" class="route-dialog-state"><div class="route-loading-copy"><i aria-hidden="true"></i><span>正在读取 BIRD 路由</span></div></div>
        <template v-else>
          <div v-if="errorMessage" class="route-dialog-state error" :class="{ 'diagnosis-fallback': direction === 'export' }">
            <div><p>{{ errorMessage }}</p><button class="secondary-button" type="button" @click="load(true)">重试</button></div>
          </div>
          <p v-else-if="direction === 'export' && result && !result.routes.length" class="route-list-notice">
            {{ page === 1 ? "没有当前导出路由" : "当前页无导出路由" }}
          </p>
          <details v-if="direction === 'export' && peer?.session && (result || errorMessage)" class="route-diagnosis"
            :open="!!errorMessage || !result?.routes.length">
            <summary>按目标排查导出</summary>
            <ExportDiagnosis :session="peer.session" :family="family" />
          </details>
        </template>
        <template v-if="result && !pending && !errorMessage">
          <div v-if="direction === 'import' && !result.routes.length" class="route-dialog-state">没有已接受的导入路由</div>
          <div v-if="result.truncated" class="route-list-notice">路由数量较多，{{ page >= maximumRoutePage ? "已到达分页查询上限。" : "可用“下一页”继续查看。" }}</div>
          <div v-if="searchTerm.trim() && !filteredRoutes.length" class="route-dialog-state">当前页没有匹配的路由</div>
          <ol v-else-if="filteredRoutes.length" class="route-list"><li v-for="(route, index) in filteredRoutes" :key="route.prefix + index" class="route-entry"><details><summary><code class="route-entry-prefix">{{ route.prefix }}</code><span class="route-entry-summary">{{ route.summary }}</span></summary><pre>{{ route.details || route.summary }}</pre></details></li></ol>
        </template>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.route-dialog-state.diagnosis-fallback { min-height: auto; padding: 12px; }
.route-diagnosis { padding: 10px 14px; border-bottom: 1px solid var(--line); }
.route-diagnosis > summary { color: var(--accent); cursor: pointer; font-size: 13px; font-weight: 600; }
</style>
