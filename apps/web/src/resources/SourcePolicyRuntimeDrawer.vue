<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { SourcePolicyRuntimeResponse } from "@birdbox/contracts/api";
import { resourceAppliesToNode } from "@birdbox/contracts/resource-scope";
import { useDashboardStore } from "../dashboard/dashboard-store";
import RuntimeHeader from "./RuntimeHeader.vue";
import RuntimeRoutes from "./RuntimeRoutes.vue";
import { runtimeLabels, runtimePath, useRuntimeQuery, useRuntimeStatus } from "./use-runtime-read";

const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const id = ref("");
const nodeId = ref("");
const groupId = ref("");
const view = ref<"kernel" | "bird">("kernel");
const resource = computed(() => dashboard.value?.inventory.sourcePolicies?.find(item => item.id === id.value));
const nodes = computed(() => dashboard.value?.inventory.nodes.filter(node => resource.value && resourceAppliesToNode(resource.value, node.id)) ?? []);
const base = () => `/api/source-policies/${encodeURIComponent(id.value)}`;
const { data: runtime, loading, error, refresh, reset } = useRuntimeStatus<SourcePolicyRuntimeResponse>(base, 40_000);
const { data: routes, loading: routeLoading, error: routeError, load, target, reset: clearRoutes } =
  useRuntimeQuery(dialog, () => view.value === "bird" ? runtimePath(base(), { nodeId: nodeId.value, groupId: groupId.value }) : null);

const currentNode = computed(() => runtime.value?.nodes.find(node => node.nodeId === nodeId.value));
const group = computed(() => currentNode.value?.groups.find(item => item.groupId === groupId.value));
const ruleAlert = computed(() => {
  const rules = currentNode.value?.rules;
  return rules && (rules.error || rules.missing.length || rules.unexpected.length || ["pending", "missing", "error"].includes(rules.persistence));
});
const persistenceLabels = {
  ready: "已保存，可在 Agent 启动时恢复", pending: "存在待恢复操作",
  missing: "尚无恢复快照，请应用配置或升级 Agent", manual: "此节点需手工维护持久化",
  error: "恢复快照异常", unknown: "未知",
};

function close() {
  reset();
  clearRoutes();
  dialog.value?.close();
}
function open(event: WindowEventMap["birdbox:source-policy-runtime-open"]) {
  close();
  id.value = event.detail.id;
  target.value = "";
  view.value = "kernel";
  nodeId.value = nodes.value[0]?.id ?? "";
  groupId.value = resource.value?.groups[0]?.id ?? "";
  dialog.value?.showModal();
  void refresh();
}

onMounted(() => window.addEventListener("birdbox:source-policy-runtime-open", open));
onBeforeUnmount(() => window.removeEventListener("birdbox:source-policy-runtime-open", open));
</script>

<template>
  <dialog id="sourcePolicyRuntimeDialog" ref="dialog" class="editor-dialog protocol-editor protocol-runtime source-runtime-dialog"
    aria-labelledby="sourceRuntimeTitle" @cancel.prevent="close">
    <RuntimeHeader title-id="sourceRuntimeTitle" icon="network" protocol="源地址出口" kind="sourcePolicies"
      :resource-id="id" :name="resource?.label" :loading="loading" :error="error" :stale="!!runtime" refresh-label="刷新运行态"
      @close="close" @refresh="refresh">
      检查已保存配置的协议、系统规则及路由。未保存草稿不参与检查。
      <template #scope>
        <label class="protocol-form-field">节点<select v-model="nodeId" aria-label="源地址出口运行态节点">
          <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }}</option>
        </select></label>
        <label class="protocol-form-field">出口组<select v-model="groupId" aria-label="源地址出口运行态出口组">
          <option v-for="item in resource?.groups ?? []" :key="item.id" :value="item.id">{{ item.egressAddress }} · Linux {{ item.kernelTable }}</option>
        </select></label>
      </template>
    </RuntimeHeader>
    <div class="protocol-runtime-content source-runtime-content">
      <p v-if="!nodes.length" role="status">当前作用域没有可查询的节点。</p>
      <p v-else-if="runtime && !currentNode" role="alert">本次未取得所选节点的状态，请刷新运行态。</p>
      <section v-if="currentNode" :key="nodeId" class="protocol-runtime-card source-rule-summary" :class="{ 'source-runtime-warning': ruleAlert }">
        <h3>系统规则 · {{ currentNode.rules.installed ?? '未知' }} / {{ currentNode.rules.expected }} 条符合配置</h3>
        <p>检查时间：{{ new Date(currentNode.lastCheckedAt).toLocaleString() }}</p>
        <p>重启恢复：{{ persistenceLabels[currentNode.rules.persistence] }}</p>
        <p v-if="currentNode.rules.error" role="alert">{{ currentNode.rules.error }}</p>
        <details :open="!!ruleAlert">
          <summary>规则检查详情 · 缺失 {{ currentNode.rules.missing.length }} / 异常残留 {{ currentNode.rules.unexpected.length }}</summary>
          <p v-for="(rule, index) in currentNode.rules.missing" :key="'missing' + index" role="alert">缺失：{{ rule.source ? '源 ' + rule.source : '目的 ' + rule.destination }} → 表 {{ rule.table }} · 优先级 {{ rule.priority }}</p>
          <p v-for="(rule, index) in currentNode.rules.unexpected" :key="'extra' + index" role="alert">异常残留：{{ rule.source || rule.destination }} → 表 {{ rule.table }} · 优先级 {{ rule.priority }}</p>
          <pre>{{ currentNode.rules.raw || '未获得系统规则详情' }}</pre>
        </details>
      </section>
      <section v-if="group" :key="groupId" class="protocol-runtime-card source-group-runtime">
        <h3>出口 {{ group.egressAddress }}</h3>
        <p><code>{{ group.table }}</code> → Linux 表 {{ group.kernelTable }}</p>
        <p v-if="group.skipped" class="protocol-notice">本机就是此出口，不生成对应策略表与系统规则，继续使用正常底层路由。</p>
        <div class="source-runtime-protocols">
          <details v-for="protocol in group.protocols" :key="protocol.name" :open="!!protocol.error">
            <summary>{{ protocol.kind }} · {{ runtimeLabels[protocol.state] }}</summary>
            <p v-if="protocol.error" role="alert">{{ protocol.error }}</p>
            <pre>{{ protocol.raw || '无可用协议详情' }}</pre>
          </details>
        </div>
      </section>
      <div class="source-runtime-views" role="group" aria-label="源地址出口路由视图">
        <button class="secondary-button" type="button" :aria-pressed="view === 'kernel'" @click="view = 'kernel'">Linux 已安装路由</button>
        <button class="secondary-button" type="button" :aria-pressed="view === 'bird'" @click="view = 'bird'">BIRD 策略表路由</button>
      </div>
      <section v-if="view === 'kernel'" aria-label="源地址出口内核路由">
        <p class="protocol-help">直接读取 Linux 策略表。默认路由缺失时，请检查出口在 master4 中能否递归到达。</p>
        <p v-if="group?.routeError" role="alert">{{ group.routeError }}</p>
        <p v-if="group">{{ group.kernelRoutes.length }} 条{{ group.routesTruncated ? '（最多展示 200 条，已截断）' : '' }}</p>
        <details v-for="(route, index) in group?.kernelRoutes ?? []" :key="index" class="protocol-runtime-route">
          <summary><strong>{{ route.prefix }}</strong> · {{ route.gateway ? '经 ' + route.gateway : route.type }} {{ route.interface ?? '' }}</summary>
          <pre>{{ route.raw }}</pre>
        </details>
        <p v-if="group && !group.routeError && !group.kernelRoutes.length">此内核表暂无路由{{ resource?.enabled ? '，请结合协议状态与出口可达性排查' : '，配置已停用' }}。</p>
      </section>
      <section v-else aria-label="源地址出口 BIRD 路由">
        <p class="protocol-help">显示 BIRD 策略表中的默认路由和复制的内部路由。请结合 Linux 安装结果判断转发是否生效。</p>
        <form class="protocol-route-query source-bird-query" @submit.prevent="load">
          <label>目标 IPv4（可选）<input v-model="target" aria-label="源地址出口目标 IP" placeholder="例如 198.51.100.1"></label>
          <button class="primary-button" :disabled="routeLoading || !nodeId || !groupId" type="submit">{{ routeLoading ? '查询中…' : '查询路由' }}</button>
        </form>
        <RuntimeRoutes :result="routes" :loading="routeLoading" :error="routeError" empty="暂无匹配路由。" />
      </section>
    </div>
  </dialog>
</template>

<style scoped>
.source-runtime-dialog :deep(.protocol-runtime-toolbar) label { flex: 1 1 174px; min-width: 0; }
.source-runtime-warning { border-color: var(--red-border); }
.source-runtime-protocols { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 8px; }
.source-runtime-protocols details { min-width: 0; padding: 10px; border: 1px solid var(--line); border-radius: 6px; }
.source-runtime-views { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0; }
.source-runtime-views [aria-pressed=true] { border-color: var(--accent); color: var(--accent-dark); background: var(--accent-soft); }
@media (max-width: 600px) {
  .source-runtime-dialog :deep(.protocol-runtime-toolbar) { padding: 10px 14px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .source-runtime-dialog :deep(.protocol-runtime-toolbar) label { grid-column: 1 / -1; }
  .source-runtime-dialog :deep(.protocol-runtime-toolbar button) { width: 100%; min-width: 0; padding: 8px; }
}
</style>
