<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { RouteDetailsResponse } from "@birdbox/contracts/api";
import type { AddressFamily, BgpSession } from "@birdbox/contracts/inventory";
import { prefixMembership } from "@birdbox/contracts/prefix-lookup";
import { api } from "../shared/api-client";
import { useLatestRead } from "../shared/use-latest-read";
import { checkTime, diagnosisTarget, routeAction, routeSource } from "../shared/route-evidence";
import { policyText } from "../sessions/session-changes";
import { useDashboardStore } from "./dashboard-store";
import { matchesQuery, routeQuery } from "./route-pages";

const props = defineProps<{ session: BgpSession; family: AddressFamily }>();
const { dashboard } = useDashboardStore();
const target = ref("");
const parsed = computed(() => diagnosisTarget(target.value));
const invalid = computed(() => !!target.value.trim() && parsed.value?.family !== props.family);
const channel = computed(() => props.session.channels[props.family]);
const expectedTable = computed(() => channel.value.table || (props.family === "ipv4" ? "master4" : "master6"));
const policy = computed(() => {
  const { exportPolicy, exportDefineId } = channel.value;
  const resources = dashboard.value?.inventory;
  return resources ? policyText(exportPolicy, "export", exportDefineId, resources) : "未知";
});
const membership = computed(() => {
  const { exportPolicy, exportDefineId } = channel.value;
  if (exportPolicy.mode === "custom" || exportPolicy.formAction !== "cidr") return "";
  const define = dashboard.value?.inventory.defines.find(item => item.id === exportDefineId);
  if (!define || define.type === "expression" || !define.enabled) return "引用的清单不可用，匹配结果未知。";
  const prefix = parsed.value?.prefix;
  if (!prefix) return "填写带长度的 CIDR 可核对清单匹配。";
  const match = prefixMembership(prefix, define.entries);
  if (match.status === "unknown") return "清单匹配结果未知。";
  return (match.status === "match" ? `${prefix} 命中条目 ${match.entry}。` : `${prefix} 未命中清单。`)
    + "仅核对前缀规则，实际结果请查看导出查询。";
});

const { data, loading, refresh, reset } = useLatestRead(async signal => {
  const query = { session: props.session, family: props.family, direction: "export" as const, page: 1 };
  const ip = parsed.value!.address, prefix = parsed.value!.prefix;
  const revision = dashboard.value?.inventoryRevision;
  async function read(view: "table" | "protocol") {
    try {
      const response = await api<RouteDetailsResponse>(routeQuery(query) + "&view=" + view + "&target=" + encodeURIComponent(ip),
        { signal, timeoutMs: 30_000 });
      const lookup = response.lookup;
      if (!matchesQuery(response, query) || lookup?.view !== view || lookup.target !== ip || lookup.inventoryRevision !== revision ||
          response.table !== expectedTable.value) throw new Error("目标、表或库存版本不一致，请刷新后重试");
      const routes = response.routes;
      const exact = prefix && routes.some(route => diagnosisTarget(route.prefix)?.prefix === prefix);
      const status = exact ? "包含目标前缀" : routes.length ? (prefix ? "有匹配路由，目标前缀未确认" : "找到匹配路由")
        : response.truncated ? "结果不完整，无法判断" : "本次目标查询未匹配";
      return { view, status, exact: !!exact, time: checkTime(lookup.checkedAt), routes, truncated: response.truncated, error: "" };
    } catch (error) {
      signal.throwIfAborted();
      return { view, status: "未知", exact: false, time: "", routes: [], truncated: false, error: error instanceof Error ? error.message : "读取失败" };
    }
  }
  const [local, exported] = await Promise.all([read("table"), read("protocol")]);
  return { local, exported };
});

const inference = computed(() => {
  if (!data.value) return "";
  const { local, exported } = data.value;
  if (local.error || exported.error || local.truncated || exported.truncated) return "证据不完整，策略结果未知。";
  if (exported.routes.length && parsed.value?.prefix && !exported.exact) return "仅匹配到其他长度的前缀，尚不能确认目标前缀的发布情况。";
  if (exported.routes.length) return dashboard.value?.simulated
    ? "模拟导出查询有匹配。实际发布和接收需在设备与独立对端核对。"
    : "BIRD 导出查询有匹配。对端是否收到仍需在对端核实。";
  if (!local.routes.length) return "本地表没有返回候选。请先检查路由起源、表名和 Static 状态。";
  const rule = channel.value.exportPolicy;
  if (rule.mode !== "custom" && rule.formAction === "none" && !rule.steps.some(step => step.type === "function")) {
    return "已保存策略禁止导出。若需发布，请先核对该地址族的导出范围。";
  }
  return "本地有候选，导出查询未匹配。具体原因未知，请核对选路、导出策略及会话状态。";
});
function diagnose() {
  if (!parsed.value || invalid.value || loading.value) return;
  reset();
  void refresh();
}
watch([target, () => props.session.id, () => props.family, () => dashboard.value?.inventoryRevision], reset, { flush: "sync" });
</script>

<template>
  <section class="export-diagnosis" aria-label="导出排查">
    <p v-if="dashboard?.simulated" class="protocol-notice">模拟数据 · 仅按示例静态路由和可视化前缀规则演示，未连接独立对端。</p>
    <p>在 {{ expectedTable }} 查询目标地址。填写 CIDR 时按首个地址查询，单次匹配不能证明整个网段的发布情况。</p>
    <form @submit.prevent="diagnose">
      <input v-model.trim="target" :aria-invalid="invalid" required maxlength="128" placeholder="目标 IP 或 CIDR" aria-label="排查目标 IP 或 CIDR">
      <button type="submit" class="secondary-button" :disabled="loading || !parsed || invalid">{{ loading ? "核对中…" : data?.local.error || data?.exported.error ? "重试排查" : "排查导出" }}</button>
    </form>
    <p v-if="invalid" class="field-error">请填写有效的 {{ family === 'ipv4' ? 'IPv4' : 'IPv6' }} 地址或前缀。</p>
    <p v-else-if="parsed?.prefix">核对 {{ parsed.prefix }} · 查询地址 {{ parsed.address }}</p>
    <template v-if="data">
      <p role="status" class="diagnosis-outcome">{{ inference }}</p>
      <ol>
        <li v-for="item in [data.local, data.exported]" :key="item.view">
          <strong>{{ item.view === 'table' ? '本地表 · ' + expectedTable : '导出查询 · ' + session.protocolName }} · {{ item.status }}</strong>
          <small>{{ item.error || item.time }}</small>
          <details v-for="(route, index) in item.routes" :key="index">
            <summary>{{ route.prefix }} · 来源 {{ routeSource(route) || '未知' }}</summary>
            <p v-if="routeAction(route)">{{ routeAction(route) }}</p>
            <pre>{{ route.summary + '\n' + route.details }}</pre>
          </details>
          <p v-if="item.truncated">候选较多，仅展示部分路由。</p>
          <p v-if="item.view === 'table'">已保存导出策略 · {{ policy }}</p>
          <p v-if="item.view === 'table' && membership">{{ membership }}</p>
        </li>
      </ol>
    </template>
  </section>
</template>

<style scoped>
.export-diagnosis { padding: 10px 0 0; font-size: 13px; overflow-wrap: anywhere; }
.export-diagnosis :is(h3, p) { margin: 0 0 8px; line-height: 1.6; }
.export-diagnosis form { display: flex; flex-wrap: wrap; gap: 8px; padding: 0; margin: 0 0 8px; }
.export-diagnosis .diagnosis-outcome {
  padding: 8px 10px; background: var(--surface-soft); border-left: 3px solid var(--accent); color: var(--ink);
}
.export-diagnosis input { min-width: 0; flex: 1 1 170px; }
.export-diagnosis ol { margin-block: 12px; padding-left: 22px; }
.export-diagnosis li { margin-bottom: 12px; }
.export-diagnosis small { display: block; color: var(--muted); margin-block: 4px; }
.export-diagnosis summary { cursor: pointer; color: var(--accent); }
.export-diagnosis pre { white-space: pre-wrap; overflow: auto; max-height: 140px; }
</style>
