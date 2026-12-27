<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

import type { RoutePathResponse } from "@birdbox/contracts/api";

import { routeAddress, noRoute, routeOutcome, checkTime } from "../shared/route-evidence";
import RouteOrigin from "../shared/RouteOrigin.vue";
import { locateStatic } from "../shared/events";
import UiIcon from "../shared/UiIcon.vue";
import { useLatestRead } from "../shared/use-latest-read";
import { api } from "../shared/api-client";
import { useDashboardStore } from "./dashboard-store";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const target = ref("");
const node = computed(() => dashboard.value?.node ?? null);
const address = computed(() => routeAddress(target.value.trim()));
const invalid = computed(() => !!target.value.trim() && !address.value);
const targetFamily = computed(() => address.value?.family === "ipv4" ? "IPv4" : address.value ? "IPv6" : "自动识别");

const { data: result, loading: pending, error: errorMessage, refresh, cancel, reset } = useLatestRead(async signal => {
  const selected = node.value;
  const requested = address.value;
  if (!selected || !requested) throw new Error("请选择节点并输入目标 IP。");
  const path = `/api/nodes/${encodeURIComponent(selected.id)}/route-path?target=${encodeURIComponent(requested.address)}`;
  const response = await api<RoutePathResponse>(path, { signal, timeoutMs: 30_000 });
  if (response?.node?.id !== selected.id || response.target !== requested.address || response.family !== requested.family ||
    response.table !== (requested.family === "ipv4" ? "master4" : "master6") || !Array.isArray(response.routes) ||
    response.routes.some(route => typeof route?.summary !== "string" || !Array.isArray(route.nextHops))) {
    throw new Error("当前节点的路径响应不完整，或目标和路由表与查询不一致。");
  }
  if (response.status === "unparsed") return response;
  if (!noRoute(response) && (!response.reachable || response.error)) throw new Error(response.error || "节点当前不可达");
  return response;
});
watch([target, () => node.value?.id], reset, { flush: "sync" });

function close(staticId?: string): void {
  cancel();
  closeDialog(dialog.value, () => {
    reset();
    if (staticId) locateStatic(staticId);
  });
}
function query(): void {
  if (pending.value || !address.value) return;
  reset();
  void refresh();
}
function open(event: Event): void {
  if (!node.value) return;
  reset();
  target.value = event instanceof CustomEvent && typeof event.detail?.target === "string" ? event.detail.target : "";
  showDialog(dialog.value);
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
  <dialog ref="dialog" class="route-dialog route-path-dialog" aria-labelledby="routePathDialogTitle" @cancel.prevent="close()">
    <div class="route-dialog-shell">
      <header class="route-dialog-head">
        <div><h2 id="routePathDialogTitle">查询到目标 IP 的路径</h2><span>{{ node?.name ?? "节点" }} · {{ dashboard?.simulated ? '模拟路由表' : '从当前 BIRD 路由表查询' }}</span></div>
        <button class="icon-button" type="button" title="关闭" aria-label="关闭路径查询" @click="close()"><UiIcon name="close" /></button>
      </header>
      <form class="route-path-form" @submit.prevent="query">
        <label class="field full-width"><span class="field-label">目标 IP</span><input v-model="target" :aria-invalid="invalid" type="text" inputmode="url" maxlength="128" placeholder="例如 192.0.2.1 或 2001:db8::1" autocomplete="off" required /><span class="field-hint">地址族：{{ targetFamily }}</span></label>
        <button class="primary-button" type="submit" :disabled="pending || !address">{{ pending ? "正在查询" : "查询路径" }}</button>
      </form>
      <div class="route-dialog-meta">
        <span>{{ invalid ? "地址无效" : pending ? "查询中" : errorMessage ? "读取失败" : result?.status === "unparsed" ? "无法解析"
          : result ? noRoute(result) ? "无匹配路由" : result.routes.length + (result.truncated ? "+" : "") + " 条候选路由" : "尚未查询" }}</span>
        <span v-if="result">Table {{ result.table }} · 本次检查 {{ checkTime(result.checkedAt) }}</span>
      </div>
      <div class="route-dialog-body route-path-body" aria-live="polite">
        <div v-if="invalid" class="route-dialog-state error" role="alert">请输入有效的 IPv4 或 IPv6 地址，不含掩码或端口。</div>
        <div v-else-if="pending" class="route-dialog-state"><div class="route-loading-copy"><i aria-hidden="true"></i><span>正在读取节点路由表</span></div></div>
        <div v-else-if="errorMessage" class="route-dialog-state error"><div><p>{{ errorMessage }}</p><button class="secondary-button" type="button" @click="query">重试</button></div></div>
        <div v-else-if="result?.status === 'unparsed'" class="route-dialog-state error">{{ result.error || '未能解析节点返回的路由内容。' }}</div>
        <div v-else-if="result && result.routes.length === 0" class="route-dialog-state">没有找到到达该目标 IP 的路由</div>
        <div v-else-if="!result" class="route-dialog-state">输入目标 IPv4 或 IPv6 地址后查询下一跳。</div>
        <template v-else-if="result">
          <p class="route-list-notice">以下为 BIRD 候选路由，实际转发还取决于选路和系统路由表。</p>
          <ol class="route-list">
            <li v-for="(route, i) in result.routes" :key="i" class="route-entry route-path-entry">
              <details open>
                <summary><code class="route-entry-prefix">{{ route.prefix }}</code><span class="route-entry-summary">{{ route.summary }}</span></summary>
                <div class="route-path-hops">
                  <span v-for="(hop, index) in route.nextHops" :key="hopKey(hop.address, hop.interface, index)" class="route-path-hop"><strong>{{ index + 1 }}</strong><code>{{ hop.address ?? "直连接口" }}</code><span v-if="hop.interface">on {{ hop.interface }}</span></span>
                  <strong v-if="!route.nextHops.length">{{ routeOutcome(route) }}</strong>
                </div>
                <RouteOrigin :route="route" :node-id="result.node.id" @open="close($event)" />
                <pre>{{ route.prefix + ' ' + route.summary + '\n' + route.details }}</pre>
              </details>
            </li>
          </ol>
          <p v-if="result.truncated" class="route-list-notice">候选路由较多，仅显示前 {{ result.limit }} 条。</p>
        </template>
      </div>
    </div>
  </dialog>
</template>
