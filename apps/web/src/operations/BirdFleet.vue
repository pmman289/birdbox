<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import UiIcon from "../shared/UiIcon.vue";
import { dateText, downloadText, problem } from "./bird-client";
import { inspectNode, type Inspection, type InspectionRow } from "./fleet";
import BirdOutput from "./BirdOutput.vue";

const props = defineProps<{ nodes: ManagedNode[]; revision: number; active: boolean; open?: Inspection }>();
const emit = defineEmits<{ opened: []; locate: [row: InspectionRow] }>();
const tasks: Inspection[] = [
  { op: "check", args: {}, title: "综合巡检 · 进程、配置与协议" },
  { op: "files", args: {}, title: "受管文件一致性" },
  { op: "service-status", args: {}, title: "系统服务状态" },
  { op: "disk-check", args: {}, title: "磁盘配置语法" },
  { op: "memory", args: {}, title: "内存占用" },
  { op: "routes", args: { table: "all", summary: "count" }, title: "路由表规模" },
  { op: "bfd", args: {}, title: "BFD 会话" },
  { op: "ospf-neighbors", args: {}, title: "OSPF 邻居" },
];
const compared = shallowRef<Inspection>();
const index = ref(0);
const task = computed(() => index.value === -1 && compared.value ? compared.value : tasks[index.value]!);
const selected = ref<string[]>([]);
const results = ref<InspectionRow[]>([]);
const labels = { waiting: "待查询", reading: "查询中", done: "完成", attention: "需关注", partial: "部分获取", error: "未获取", canceled: "已取消" };
const running = ref(false);
const flagged = ref(false);
const completed = computed(() => results.value.filter(row => ["done", "attention", "partial", "error"].includes(row.status)).length);
const needsReview = (row: InspectionRow) => ["attention", "partial", "error", "canceled"].includes(row.status);
const issues = computed(() => results.value.filter(needsReview));
const retryable = computed(() => {
  const ids = new Set(selected.value);
  return results.value.filter(row => ids.has(row.target.node.id) && ["partial", "error", "canceled"].includes(row.status));
});
const exportText = computed(() => [task.value.title + " · 库存 " + props.revision, ...results.value.map(row =>
  `## ${row.target.node.name} (${row.target.node.id}) · ${labels[row.status]} ${row.checked}\n${row.summary}\n${row.details}`)].join("\n\n"));
let controller: AbortController | undefined;

function cancel() {
  controller?.abort();
  controller = undefined;
  for (const row of results.value) if (row.status === "reading" || row.status === "waiting") row.status = "canceled";
  running.value = false;
}

async function start(retry = false) {
  if (running.value || !selected.value.length || (retry && !retryable.value.length)) return;
  const ids = new Set(selected.value);
  const plan = task.value;
  const group = new AbortController();
  controller = group;
  running.value = true;
  flagged.value = false;
  if (!retry) {
    results.value = props.nodes.filter(node => ids.has(node.id)).map(node => ({
      target: { node, revision: props.revision }, status: "waiting", summary: "", details: "", checked: "",
    }));
  }
  const queue = retry ? retryable.value : results.value;
  for (const row of queue) Object.assign(row, { status: "waiting", summary: "", details: "", checked: "", protocol: undefined });
  let next = 0;
  async function worker() {
    while (!group.signal.aborted && next < queue.length) {
      const row = queue[next++]!;
      row.status = "reading";
      try {
        const response = await inspectNode(row.target, plan, group.signal);
        if (!group.signal.aborted) Object.assign(row, response);
      } catch (error) {
        if (!group.signal.aborted) {
          row.status = "error";
          row.summary = problem(error);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  if (controller === group) { running.value = false; controller = undefined; }
}

watch(() => props.revision, () => {
  cancel();
  selected.value = props.nodes.map(node => node.id);
  results.value = [];
}, { immediate: true });
watch(() => props.active, yes => { if (!yes) cancel(); });
watch(() => props.open, item => {
  if (!item) return;
  cancel();
  compared.value = item;
  index.value = -1;
  results.value = [];
  emit("opened");
}, { immediate: true });
watch(index, () => { results.value = []; });
onBeforeUnmount(cancel);
</script>

<template>
  <section class="bo-box bo-fleet">
    <div class="bo-heading">
      <h3>批量巡检</h3>
      <button v-if="results.length" type="button" class="bo-link" :disabled="running" @click="downloadText('birdbox-inspection-' + revision + '.txt', exportText)">
        <UiIcon name="arrowDown" :size="16" />导出报告
      </button>
    </div>
    <p class="bo-note">只读查询，每次最多并行读取 3 个节点。切换页面会取消未完成的请求。</p>
    <div class="bo-actions">
      <select v-model="index" aria-label="巡检项目" :disabled="running">
        <option v-if="compared" :value="-1">多节点对照 · {{ compared.title }}</option>
        <option v-for="(item, i) in tasks" :key="item.op" :value="i">{{ item.title }}</option>
      </select>
      <button v-if="!running" type="button" class="primary-button" :disabled="!selected.length" @click="start()">
        <UiIcon name="start" :size="15" />开始巡检 · {{ selected.length }} 个节点
      </button>
      <button v-else class="secondary-button" type="button" @click="cancel">取消巡检</button>
      <button v-if="!running && retryable.length" type="button" class="secondary-button" @click="start(true)">
        <UiIcon name="refresh" :size="15" />重查未完成 · {{ retryable.length }} 个节点
      </button>
    </div>
    <code v-if="index === -1" class="bo-command">{{ task.title }}</code>
    <details class="bo-details" open>
      <summary>节点范围 · {{ selected.length }} / {{ nodes.length }}</summary>
      <div class="bo-actions">
        <button type="button" class="bo-link" :disabled="running" @click="selected = nodes.map(node => node.id)">全选节点</button>
        <button type="button" class="bo-link" :disabled="running" @click="selected = []">清空选择</button>
      </div>
      <div class="bo-selections">
        <label v-for="node in nodes" :key="node.id" class="bo-check">
          <input v-model="selected" type="checkbox" :value="node.id" :disabled="running">{{ node.name }}
        </label>
      </div>
    </details>
    <template v-if="results.length">
      <p v-if="!running && retryable.length" class="bo-note">重查仅更新已勾选且结果不完整或已取消的节点，其他节点保留原查询时间和结果。</p>
      <div class="bo-heading"><h4><span role="status">已查 {{ completed }} / {{ results.length }} · 需核对 {{ issues.length }}</span></h4>
        <label class="bo-check"><input v-model="flagged" type="checkbox">只看需核对的结果</label>
      </div>
      <progress :value="completed" :max="results.length" aria-label="巡检进度"></progress>
      <p v-if="flagged && !issues.length" class="bo-note">{{ running ? "正在巡检…" : "本次没有需要核对的结果。" }}</p>
      <div v-for="row in flagged ? issues : results" :key="row.target.node.id" class="bo-report-row">
        <div>
          <b>{{ row.target.node.name }}</b>
          <span class="bo-state" :class="{ 'bo-up': row.status === 'done', 'bo-attention': needsReview(row) }">{{ labels[row.status] }}</span>
          <span>{{ row.summary }}</span>
          <small>{{ row.checked && dateText(row.checked) }}</small>
          <button type="button" class="bo-link" :disabled="running" @click="emit('locate', row)">查看节点<UiIcon name="next" :size="15" /></button>
        </div>
        <details v-if="row.details" class="bo-details">
          <summary>查看输出</summary>
          <BirdOutput :title="row.target.node.name" :content="row.details" :name="row.target.node.id + '-inspection.txt'" compact />
        </details>
      </div>
    </template>
  </section>
</template>
