<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { RpkiRoaResponse, RpkiRuntimeResponse } from "@birdbox/contracts/api";
import type { AddressFamily } from "@birdbox/contracts/inventory";
import { resourceAppliesToNode } from "@birdbox/contracts/resource-scope";
import { useDashboardStore } from "../dashboard/dashboard-store";
import RuntimeHeader from "./RuntimeHeader.vue";
import { runtimeLabels, runtimePath, useRuntimeQuery, useRuntimeStatus } from "./use-runtime-read";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const id = ref("");
const nodeId = ref("");
const family = ref<AddressFamily>("ipv4");
const search = ref("");
const resource = computed(() => dashboard.value?.inventory.rpki.find(item => item.id === id.value));
const nodes = computed(() => dashboard.value?.inventory.nodes.filter(node => resource.value && resourceAppliesToNode(resource.value, node.id)) ?? []);
const base = () => `/api/rpki/${encodeURIComponent(id.value)}`;
const { data: runtime, loading, error, refresh, reset } = useRuntimeStatus<RpkiRuntimeResponse>(base);
const { data: roas, loading: roaLoading, error: roaError, load, reset: clearRoas } =
  useRuntimeQuery<RpkiRoaResponse>(dialog, () => runtimePath(base(), { nodeId: nodeId.value, family: family.value }, "roas"));
const filtered = computed(() => {
  const keyword = search.value.trim().toLowerCase();
  return roas.value?.entries.filter(entry => `${entry.prefix} AS${entry.asn}`.toLowerCase().includes(keyword)) ?? [];
});
const labels = { ...runtimeLabels, start: "连接中" };
const alerts = computed(() => {
  const byNode = new Map<string, string>();
  if (resource.value?.sourceType !== "server") return byNode;
  for (const node of runtime.value?.nodes ?? []) {
    const issues = new Set<string>();
    if (!node.protocols.length) issues.add("连接状态未知");
    for (const instance of node.protocols) {
      if (instance.state === "disabled") issues.add("来源已停用");
      else if (instance.state === "error" || instance.state === "unknown") issues.add("连接状态未知");
      else if (instance.state !== "up" || !/^established$/i.test(instance.rtrState ?? "")) {
        issues.add(instance.rtrState ? "连接异常 · " + instance.rtrState : "连接未确认");
      }
      for (const channel of instance.channels) {
        if (channel.state?.toUpperCase() !== "UP") issues.add((channel.family === "ipv4" ? "IPv4" : "IPv6") + " 通道 " + (channel.state ?? "未知"));
      }
    }
    if (issues.size) byNode.set(node.nodeId, "RTR " + [...issues].join(" · "));
  }
  return byNode;
});
const activeAlert = computed(() => {
  if (resource.value?.sourceType !== "server") return "";
  if (error.value || !runtime.value?.nodes.some(node => node.nodeId === nodeId.value)) return "RTR 连接状态待核对";
  return alerts.value.get(nodeId.value) ?? "";
});

function close() {
  reset();
  clearRoas();
  dialog.value?.close();
}
function open(event: WindowEventMap["birdbox:rpki-runtime-open"]) {
  close();
  id.value = event.detail.id;
  search.value = "";
  nodeId.value = nodes.value[0]?.id ?? "";
  family.value = resource.value?.roa4Table ? "ipv4" : "ipv6";
  dialog.value?.showModal();
  void refresh();
  load();
}

onMounted(() => window.addEventListener("birdbox:rpki-runtime-open", open));
onBeforeUnmount(() => window.removeEventListener("birdbox:rpki-runtime-open", open));
</script>

<template>
  <dialog id="rpkiRuntimeDialog" ref="dialog" class="editor-dialog protocol-editor protocol-runtime rpki-runtime-dialog"
    aria-labelledby="rpkiRuntimeTitle" @cancel.prevent="close">
    <RuntimeHeader title-id="rpkiRuntimeTitle" icon="shield" protocol="RPKI" kind="rpki" :resource-id="id"
      :name="resource?.label" :loading="loading" :error="error" :stale="!!runtime" @close="close" @refresh="refresh">
      {{ resource?.sourceType === 'file' ? '本地 ROA 文件通过 Static 协议加载，状态与 RTR 连接无关。' : '读取实际 RTR 连接及 ROA Channel 状态，ROA 数量不代表连接已建立。' }}
    </RuntimeHeader>
    <div class="protocol-runtime-content rpki-runtime-content">
      <section v-for="node in runtime?.nodes ?? []" :key="node.nodeId" class="protocol-runtime-card">
        <h3>{{ nodes.find(n => n.id === node.nodeId)?.name ?? node.nodeId }}
          <span v-if="alerts.has(node.nodeId)" class="rtr-warning">{{ alerts.get(node.nodeId) }}</span>
        </h3>
        <p>本次检查时间 {{ new Date(node.lastCheckedAt).toLocaleString() }}<template v-if="resource?.sourceType === 'server'"> · 最后同步成功时间未知</template></p>
        <article v-for="instance in node.protocols" :key="instance.name">
          <h4>{{ instance.name }} · {{ labels[instance.state] }}</h4>
          <p v-if="instance.error" class="protocol-error" role="alert">{{ instance.error }}</p>
          <p v-if="instance.rtrState">RTR 状态：{{ instance.rtrState }}</p>
          <p v-for="channel in instance.channels" :key="channel.family">
            {{ channel.family === 'ipv4' ? 'IPv4' : 'IPv6' }} · {{ channel.table }} · {{ channel.state ?? '未知' }} · 导入 {{ channel.imported ?? '未知' }} 条 ROA
          </p>
          <details><summary>原始协议详情</summary><pre>{{ instance.raw || '无可用详情' }}</pre></details>
        </article>
      </section>
      <div class="protocol-runtime-section-title">
        <h3>ROA Table 明细</h3>
        <p v-if="activeAlert" class="rtr-warning" role="status">{{ activeAlert }}。表中可能保留旧记录，无法确认数据已同步。</p>
        <p class="protocol-help">显示前缀、允许的最大长度与授权 ASN。搜索只筛选本次读取结果。</p>
      </div>
      <p v-if="!nodes.length" role="status">当前作用域没有可查询的节点。</p>
      <form v-else class="protocol-route-query rpki-roa-controls" @submit.prevent="load">
        <label>节点<select v-model="nodeId" aria-label="ROA 查询节点">
          <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }}</option>
        </select></label>
        <label>地址族<select v-model="family" aria-label="ROA 查询地址族">
          <option v-if="resource?.roa4Table" value="ipv4">IPv4</option>
          <option v-if="resource?.roa6Table" value="ipv6">IPv6</option>
        </select></label>
        <button class="primary-button" type="submit" :disabled="roaLoading">{{ roaLoading ? '查询中…' : '查询 ROA' }}</button>
      </form>
      <p v-if="roaLoading" role="status">正在查询 ROA…</p>
      <p v-else-if="roaError" class="protocol-error" role="alert">{{ roaError }}</p>
      <template v-else-if="roas">
        <div class="runtime-result-summary">
          <p role="status">{{ roas.table }} · {{ filtered.length }} / {{ roas.entries.length }} 条{{ roas.truncated ? '（已截断，最多 ' + (roas.limit || 200) + ' 条）' : '' }}</p>
          <input v-model="search" type="search" placeholder="搜索已读取的前缀 / ASN" aria-label="搜索 ROA 前缀或 ASN">
        </div>
        <div v-if="filtered.length" class="rpki-roa-table" role="region" tabindex="0" aria-label="ROA 查询结果">
          <table><thead><tr><th scope="col">前缀</th><th scope="col">Max Length</th><th scope="col">ASN</th><th scope="col">来源协议</th></tr></thead>
            <tbody><tr v-for="(entry, index) in filtered" :key="index">
              <td>{{ entry.prefix }}</td><td>{{ entry.maxLength }}</td><td>AS{{ entry.asn }}</td><td>{{ entry.protocol ?? '未知' }}</td>
            </tr></tbody>
          </table>
        </div>
        <p v-else-if="roas.entries.length">本次结果中没有匹配项。<button type="button" class="secondary-button compact-command" @click="search = ''">清除关键词</button></p>
        <p v-else>暂无匹配 ROA，请检查来源状态、节点和地址族。</p>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.rpki-roa-table { overflow: auto; margin-top: 14px; max-height: 45dvh; }
.rtr-warning { display: block; width: fit-content; margin: 5px 0; border-left: 3px solid var(--amber); border-radius: 4px; background: var(--amber-soft); padding: 6px 9px; color: var(--amber-text); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
table { width: 100%; border-collapse: collapse; font: 12px var(--font-mono); white-space: nowrap; }
td, th { padding: 10px; text-align: left; border-bottom: 1px solid var(--line); }
th { position: sticky; top: 0; background: var(--surface-soft); color: var(--ink-soft); }
</style>
