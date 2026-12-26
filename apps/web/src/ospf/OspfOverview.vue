<script setup lang="ts">
import { computed, ref } from "vue";
import UiIcon from "../shared/UiIcon.vue";
import type { NodeHealth } from "./runtime-summary";

interface DomainSummary {
  id: string;
  name: string;
}

const props = defineProps<{
  domains: DomainSummary[];
  domainId: string | null;
  domainName: string;
  loadingState: "loading" | "ready" | "error";
  loadError: string;
  nodeCount: number;
  linkCount: number;
  nodes: NodeHealth[];
  actionPending: "preview" | "draft" | "save" | null;
  ready: boolean;
  conflicted: boolean;
  dirty: boolean;
  storedDraft?: boolean;
}>();

const emit = defineEmits<{
  "update:domainName": [value: string];
  select: [id: string];
  new: [];
  remove: [];
  retry: [];
  preview: [];
  runtime: [nodeId?: string];
  draft: [];
  save: [];
} >();

function requestDomainChange(event: Event) {
  const picker = event.currentTarget as HTMLSelectElement;
  const requested = picker.value;
  // A native select updates before change fires. Restore the controlled
  // value first: declining a discard prompt produces no Vue state change.
  picker.value = props.domainId ?? "";
  if (requested && requested !== props.domainId) emit("select", requested);
}

const expanded = ref(false);
const warnings = computed(() => props.nodes.filter(node => node.tone === "warn"));
const warningCount = computed(() => warnings.value.length);
const enabledNodes = computed(() => props.nodes.filter(node => node.tone !== "off"));
const checkedNodes = computed(() => enabledNodes.value.filter(node => node.counts));
const neighborCount = computed(() => checkedNodes.value.reduce((total, node) => total + (node.counts?.neighbors ?? 0), 0));
const routeCounts = computed(() => checkedNodes.value.flatMap(node => node.counts?.routes ?? []));
const routeCount = computed(() => !props.ready || !routeCounts.value.length ? null
  : routeCounts.value.reduce((total, count) => total + count, 0));
const hasRuntime = computed(() => props.ready && checkedNodes.value.length > 0);
function coverage(reported: number, label: string) {
  if (!props.ready || !reported) return "暂无运行数据";
  return reported < enabledNodes.value.length ? `已统计 ${reported} / ${enabledNodes.value.length} 个启用节点` : label;
}
const statusLabel = computed(() => {
  if (props.loadingState === "loading") return "正在加载";
  if (props.loadingState === "error") return "加载失败";
  if (warningCount.value) return `${warningCount.value} 个节点需要关注`;
  if (!props.nodes.length) return props.nodeCount ? "尚未应用" : "等待添加节点";
  if (!enabledNodes.value.length) return "成员已停用";
  if (enabledNodes.value.some(node => node.tone === "waiting")) return "等待采集运行态";
  return "运行正常";
});
const configLabel = computed(() => {
  if (!props.ready) return "—";
  if (props.dirty) return "有待应用修改";
  if (props.storedDraft) return "草稿已保存，尚未应用";
  return props.domainId ? "已同步" : "尚未保存";
});
</script>

<template>
  <div class="ospf-overview" :class="{ expanded }">
    <div class="ospf-overview-head">
      <div>
        <h2 id="ospfTitle">OSPF 管理</h2>
        <p class="section-note">添加链路，选择两个端点，再配置接口和 Area。</p>
      </div>
      <div class="ospf-actions" :aria-busy="actionPending !== null">
        <button class="secondary-button" type="button" aria-label="查看运行态" :disabled="!ready || !nodes.length || actionPending !== null" @click="emit('runtime')">
          <UiIcon name="activity" :size="16" /><span>查看</span>运行态
        </button>
        <button class="secondary-button" type="button" :disabled="actionPending !== null || !ready || conflicted" @click="emit('draft')">
          {{ actionPending === "draft" ? "保存中" : "保存草稿" }}
        </button>
        <button class="secondary-button" type="button" aria-label="预检配置" :disabled="actionPending !== null || !ready || conflicted" @click="emit('preview')">
          {{ actionPending === "preview" ? "正在预检" : "预检" }}<span v-if="actionPending !== 'preview'">并查看变更</span>
        </button>
        <button class="primary-button" type="button" aria-label="保存并应用" :disabled="actionPending !== null || !ready || conflicted" @click="emit('save')">
          <UiIcon name="check" :size="17" /><span v-if="actionPending !== 'save'">保存并</span>{{ actionPending === "save" ? "正在应用" : "应用" }}
        </button>
      </div>
    </div>
    <div v-if="loadingState === 'loading'" class="ospf-load-status" role="status">正在加载 OSPF 域…</div>
    <div v-else-if="loadingState === 'error'" class="ospf-load-status error" role="alert">
      <span>OSPF 域加载失败，{{ loadError }}</span>
      <button class="secondary-button compact-button" type="button" @click="emit('retry')">重试</button>
    </div>
    <div class="ospf-domain-controls">
      <label v-if="domains.length" class="ospf-domain-picker">
        <span class="visually-hidden">选择已有 OSPF 域</span>
        <select :value="domainId ?? ''" :disabled="actionPending !== null || !ready" @change="requestDomainChange">
          <option value="" disabled>选择已有域</option>
          <option v-for="domain in domains" :key="domain.id" :value="domain.id">{{ domain.name }}</option>
        </select>
      </label>
      <label class="ospf-edit-name">
        <UiIcon name="edit" :size="16" />
        <input
          class="ospf-domain-name"
          :value="domainName"
          :disabled="actionPending !== null || !ready"
          aria-label="OSPF 域名称（可编辑）"
          placeholder="域名称（可编辑）"
          @input="emit('update:domainName', ($event.currentTarget as HTMLInputElement).value)"
        />
      </label>
      <button class="secondary-button" type="button" :disabled="actionPending !== null || !ready" @click="emit('new')">
        <UiIcon name="plus" :size="16" />新建域
      </button>
      <button v-if="domainId" class="text-danger-button" type="button" :disabled="actionPending !== null || !ready || conflicted" @click="emit('remove')">删除域</button>
      <small class="ospf-action-help">保存草稿不会下发配置。应用前会预检并请你确认变更。</small>
    </div>
    <button class="health-disclosure" type="button" aria-controls="ospfHealth" :aria-expanded="expanded" @click="expanded = !expanded">
      <span>域内 {{ nodeCount }} 个节点 · {{ linkCount }} 条链路</span>
      <strong>{{ warningCount ? statusLabel : configLabel }}</strong><UiIcon name="down" :size="16" />
    </button>
    <div id="ospfHealth" class="ospf-health-grid" aria-label="OSPF 健康总览">
      <article class="ospf-health-card" :class="{ warning: warningCount > 0 || loadingState === 'error' }">
        <span><UiIcon name="activity" :size="16" />域状态</span>
        <strong :key="statusLabel">{{ statusLabel }}</strong><small>已生效 {{ nodes.length }} 个成员 · 启用 {{ enabledNodes.length }} 个</small>
      </article>
      <article class="ospf-health-card">
        <span><UiIcon name="network" :size="16" />邻居</span>
        <strong :key="hasRuntime ? neighborCount : 'pending'">{{ hasRuntime ? neighborCount.toLocaleString("zh-CN") : "—" }}</strong><small>{{ coverage(checkedNodes.length, "已生效节点汇总") }}</small>
      </article>
      <article class="ospf-health-card">
        <span><UiIcon name="routes" :size="16" />OSPF 路由</span>
        <strong :key="routeCount ?? 'pending'">{{ routeCount?.toLocaleString("zh-CN") ?? "—" }}</strong><small>{{ coverage(routeCounts.length, "v2 / v3 合计") }}</small>
      </article>
      <article class="ospf-health-card" :class="{ warning: dirty || storedDraft }">
        <span><UiIcon name="layers" :size="16" />配置状态</span>
        <strong :key="configLabel">{{ configLabel }}</strong>
        <small>{{ !ready ? "等待域数据" : dirty || storedDraft ? "预检后再应用" : domainId ? "与已保存配置一致" : "新建域" }}</small>
      </article>
    </div>
    <section v-if="warnings.length" class="ospf-warning-list" aria-label="需要关注的 OSPF 节点">
      <button v-for="node in warnings" :key="node.id" type="button" :disabled="actionPending !== null"
        @click="emit('runtime', node.id)">
        <strong>{{ node.name }}</strong>
        <span>{{ node.reason }}</span>
        <UiIcon name="next" :size="16" />
      </button>
    </section>
  </div>
</template>

<style src="./overview.css"></style>
