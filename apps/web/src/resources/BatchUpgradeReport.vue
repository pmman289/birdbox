<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { AgentBatchUpgradeItem, AgentBatchUpgradeJob, AgentStatus } from "@birdbox/contracts/api";
import { knownAgentVersion, upgradeSkipKind } from "@birdbox/contracts/agent-upgrades";
import type { batchObservation } from "./batch-review";
import UiIcon, { type IconName } from "../shared/UiIcon.vue";

type Status = AgentBatchUpgradeItem["status"];
type Filter = "all" | "success" | "failed" | "skipped" | "unconfirmed" | "remaining";
type Skip = NonNullable<AgentBatchUpgradeItem["skipKind"]>;
const props = defineProps<{
  job: AgentBatchUpgradeJob;
  nodes: ReadonlyMap<string, { name: string }>;
  registrations: ReadonlyMap<string, AgentStatus>;
  checking: boolean;
  checkedAt: string;
  controllerVersion: string;
  observation: ReturnType<typeof batchObservation>;
  history: AgentBatchUpgradeJob[];
  locked: boolean;
}>();
defineEmits<{ check: []; review: [remaining: boolean]; record: [id: string] }>();

const states: Record<Status, { title: string; icon: IconName }> = {
  pending: { title: "等待中", icon: "clock" },
  running: { title: "升级中", icon: "arrowUp" },
  verifying: { title: "等待注册", icon: "refresh" },
  success: { title: "已上线", icon: "check" },
  failed: { title: "失败", icon: "warning" },
  unconfirmed: { title: "待核实", icon: "info" },
  skipped: { title: "已跳过", icon: "minus" },
};
const groups: Record<Filter, string> = {
  all: "全部", success: "成功", failed: "失败", unconfirmed: "待核实", skipped: "跳过", remaining: "剩余",
};
function category(status: Status): Exclude<Filter, "all"> {
  return status === "pending" || status === "running" || status === "verifying" ? "remaining" : status;
}
const reasons: Record<Skip, string> = {
  current: "已是目标版本", not_started: "未启动", offline: "离线", version_unknown: "版本未知",
  registration_changed: "注册变化", other: "其他跳过",
};
const skipped = computed(() => {
  const result = { current: 0, not_started: 0, offline: 0, version_unknown: 0, registration_changed: 0, other: 0 };
  for (const item of props.job.items) {
    const kind = upgradeSkipKind(item);
    if (kind) result[kind]++;
  }
  return result;
});
const selected = ref<Filter | Skip>("all");
const list = ref<HTMLElement>();
const counts = computed(() => {
  const summary = { all: props.job.items.length, success: 0, failed: 0, unconfirmed: 0, skipped: 0, remaining: 0 };
  for (const item of props.job.items) summary[category(item.status)]++;
  return summary;
});
const done = computed(() => counts.value.all - counts.value.remaining);
const completed = computed(() => props.job.status === "completed");
const allMatched = computed(() => !!props.checkedAt && props.observation.matched === counts.value.all);
const finishedAt = computed(() => props.job.finishedAt && new Date(props.job.finishedAt).toLocaleString("zh-CN", { hour12: false }));
const attention = computed(() => counts.value.failed + counts.value.unconfirmed);
const targetChanged = computed(() => !!props.controllerVersion && props.controllerVersion !== props.job.targetVersion);
const currentTarget = computed(() => props.controllerVersion || props.job.targetVersion);
function matchesTarget(registration?: AgentStatus) {
  return registration?.connected && knownAgentVersion(registration.agentVersion) && registration.agentVersion === currentTarget.value;
}
function versionLabel(registration: AgentStatus) {
  if (!targetChanged.value) return matchesTarget(registration) ? "匹配目标" : "与目标不符";
  if (matchesTarget(registration)) return "匹配当前主控目标";
  return registration.agentVersion === props.job.targetVersion
    ? "仅匹配批次目标" : "两个目标均不匹配";
}
const checkedMatches = computed(() => props.job.items.filter(item => {
  if (item.status !== "failed" && item.status !== "unconfirmed") return false;
  return matchesTarget(props.registrations.get(item.nodeId));
}).length);
const items = computed(() => {
  const entries = props.job.items.map((item, index) => ({
    item, index, name: props.nodes.get(item.nodeId)?.name ?? item.nodeId,
    registration: props.registrations.get(item.nodeId),
  }));
  if (selected.value !== "all") return entries.filter(({ item }) =>
    category(item.status) === selected.value || upgradeSkipKind(item) === selected.value);
  // Do not disturb a running queue. Pin exceptions after it ends and retain
  // the original sequence numbers, including nodes the controller skipped.
  if (completed.value && attention.value) {
    const priority = (item: AgentBatchUpgradeItem) => Number(item.status !== "failed" && item.status !== "unconfirmed");
    entries.sort((a, b) => priority(a.item) - priority(b.item));
  }
  return entries;
});
const current = computed(() => props.job.items.find(item => item.nodeId === props.job.currentNodeId));
const phase = computed(() => {
  if (!current.value) {
    if (allMatched.value) return "当前全部在线且匹配目标";
    if (!attention.value) return "批次已结束";
    return props.checkedAt ? `原批次有 ${attention.value} 台异常` : `批次已结束，${attention.value} 台需核对`;
  }
  const name = props.nodes.get(current.value.nodeId)?.name ?? current.value.nodeId;
  return current.value.status === "verifying" ? `${name} · 文件已替换，等待重新注册` : `正在升级 ${name}`;
});
watch(completed, value => { if (value && selected.value === "remaining") selected.value = "all"; });
watch([selected, completed], () => {
  list.value?.scrollTo({ top: 0 });
  // Short landscape screens scroll the whole body rather than a nested list.
  list.value?.closest(".batch-content")?.scrollTo({ top: 0 });
}, { flush: "post" });
</script>

<template>
  <section class="batch-summary" aria-label="批次进度">
    <label v-if="completed && history.length > 1" class="batch-history">
      批次记录
      <select :value="job.id" :disabled="checking" @change="$emit('record', ($event.target as HTMLSelectElement).value)">
        <option v-for="entry in history" :key="entry.id" :value="entry.id">
          {{ new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false }) }} · {{ entry.items.length }} 台 · {{ entry.id }}
        </option>
      </select>
    </label>
    <div class="batch-title">
      <h3 :class="{ issue: completed && attention && !allMatched, matched: allMatched }" aria-live="polite" aria-atomic="true">{{ phase }}</h3>
      <span>{{ targetChanged ? '批次目标' : '目标版本' }} <code>{{ job.targetVersion }}</code></span>
    </div>
    <div class="batch-meter">
      <div class="batch-track" role="progressbar" aria-label="已处理节点" aria-valuemin="0" :aria-valuemax="counts.all" :aria-valuenow="done">
        <span v-for="key in (['success', 'failed', 'unconfirmed', 'skipped'] as const)" :key="key" :class="key"
          :style="{ width: counts[key] / counts.all * 100 + '%' }"></span>
        <span v-if="!completed" class="processing" :style="{ width: 100 / counts.all + '%' }"></span>
      </div>
      <span>已处理 {{ done }} / {{ counts.all }}</span>
    </div>
    <div v-if="completed" class="batch-confirm">
      <span role="status">
        <template v-if="checkedAt">
          {{ checkedAt }} 核对<span v-if="attention"> · 异常节点中 {{ checkedMatches }} / {{ attention }} 台已匹配{{ targetChanged ? '当前主控目标' : '目标' }}</span>
        </template>
        <template v-else>批次记录 {{ finishedAt }}，运行版本可能已变化。</template>
      </span>
      <button type="button" :disabled="checking" :aria-busy="checking" @click="$emit('check')">
        <UiIcon name="refresh" :size="14" />{{ checking ? "核对中…" : "核对运行版本" }}
      </button>
    </div>
    <p v-if="targetChanged" class="batch-caption">
      当前主控目标 <code>{{ controllerVersion }}</code>，再次升级将使用此版本。
    </p>
    <div class="batch-groups" role="group" aria-label="按批次结果筛选">
      <template v-for="(label, key) in groups" :key="key">
        <button v-if="key !== 'remaining' || !completed" type="button" :class="key"
          :disabled="!counts[key]" :aria-pressed="selected === key" @click="selected = key">
          {{ label }} <strong>{{ counts[key] }}</strong>
        </button>
      </template>
    </div>
    <div v-if="counts.skipped" class="batch-reasons" role="group" aria-label="跳过原因">
      <template v-for="(reason, key) of reasons" :key="key">
        <button v-if="skipped[key]" type="button" :aria-pressed="selected === key"
          @click="selected = selected === key ? 'all' : key">{{ reason }} {{ skipped[key] }}</button>
      </template>
    </div>
    <div v-if="completed && checkedAt" class="batch-next">
      <span role="status">在线且匹配 {{ observation.matched }} / {{ counts.all }}
        <template v-if="observation.unknown"> · 待核实 {{ observation.unknown }}</template>
      </span>
      <button v-if="observation.remaining.length" type="button" class="primary-button" :disabled="locked"
        @click="$emit('review', true)">继续未启动的 {{ observation.remaining.length }} 台</button>
      <button v-if="observation.candidates.length" type="button" class="secondary-button" :disabled="locked"
        @click="$emit('review', false)">选择仍未达标节点</button>
    </div>
  </section>

  <div ref="list" class="batch-list" :class="{ 'long-batch': job.items.length > 4 }"
    :style="{ '--batch-size': job.items.length }" tabindex="0" role="region" aria-label="逐节点升级结果">
    <div v-for="{ item, index, name, registration } in items" :key="item.nodeId"
      class="batch-row" :class="[item.status, { recovered: checkedAt && matchesTarget(registration) }]" :data-node-id="item.nodeId">
      <span class="batch-number" :title="`原批次第 ${index + 1} 台`">{{ index + 1 }}</span>
      <strong>{{ name }}</strong>
      <div class="batch-detail">
        <template v-if="item.status === 'failed' && item.runningVersion">
          <span class="batch-error" :title="item.error ?? undefined">文件已替换，重新注册时未匹配批次目标</span>
          <span class="batch-versions">
            <span>当时注册 <code>{{ item.runningVersion }}</code></span>
            <span>批次目标 <code>{{ item.targetVersion }}</code></span>
          </span>
        </template>
        <span v-else-if="item.error" class="batch-error"><template v-if="targetChanged && item.status === 'skipped'">批次记录 · </template>{{ item.error }}</span>
        <span v-else-if="item.status === 'success'">注册版本 <code>{{ item.runningVersion }}</code></span>
        <span v-else-if="item.status === 'verifying'">文件已替换，等待重新注册</span>
        <span v-else-if="item.status === 'running'">正在下发升级任务</span>
        <span v-else>等待前序节点完成</span>
        <span v-if="checkedAt" class="batch-observation" :class="{ match: matchesTarget(registration) }">
          <template v-if="registration?.connected && !knownAgentVersion(registration.agentVersion)">当前在线，运行版本未知，请核对注册信息</template>
          <template v-else-if="registration?.connected">当前在线 <code>{{ registration.agentVersion }}</code>
            · {{ versionLabel(registration) }}</template>
          <template v-else>当前离线，无法核实版本</template>
        </span>
        <span v-if="item.status === 'failed' && item.result?.stage === 'replaced' && !targetChanged && !matchesTarget(registration)" class="batch-hint">
          请检查 Agent 服务是否已重启，再核对运行版本。
        </span>
      </div>
      <span :key="item.status" class="batch-state" :class="item.status">
        <UiIcon :name="states[item.status].icon" :size="15" />
        <template v-if="item.status === 'skipped'">{{ reasons[upgradeSkipKind(item) ?? 'other'] }}</template>
        <template v-else-if="checkedAt && matchesTarget(registration) && (item.status === 'failed' || item.status === 'unconfirmed')">
          当时{{ states[item.status].title }}
        </template>
        <template v-else>{{ states[item.status].title }}</template>
      </span>
    </div>
    <p class="batch-id">任务编号 <code>{{ job.id }}</code></p>
  </div>
</template>
