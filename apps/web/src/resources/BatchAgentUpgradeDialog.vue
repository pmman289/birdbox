<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import type { AgentBatchUpgradeJob, AgentBatchUpgradeResponse, AgentStatusResponse } from "@birdbox/contracts/api";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";

const batchUrl = "/api/agent/upgrades/batch";
const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const nodeIds = ref<string[]>([]);
const statuses = ref<AgentStatusResponse["agents"]>([]);
const job = ref<AgentBatchUpgradeJob | null>(null);
const loading = ref(false);
const submitting = ref(false);
const warning = ref("");
let pollTimer: number | null = null;
let reads: AbortController | undefined;

const nodesById = computed(() => new Map(dashboard.value?.inventory.nodes.map(node => [node.id, node])));
const selectedNodes = computed(() => nodeIds.value.flatMap(id => {
  const node = nodesById.value.get(id);
  return node?.transport === "agent" ? [node] : [];
}));
const connected = computed(() => new Set(statuses.value.filter(agent => agent.connected).map(agent => agent.nodeId)));
const counts = computed(() => {
  const summary = { success: 0, failed: 0, skipped: 0, running: 0, pending: 0 };
  for (const item of job.value?.items ?? []) summary[item.status]++;
  return summary;
});

function stopReading(): void {
  reads?.abort();
  reads = undefined;
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
}

function matchesSelection(value: AgentBatchUpgradeJob): boolean {
  const selected = new Set(nodeIds.value);
  return value.items.length === selected.size && value.items.every(item => selected.delete(item.nodeId));
}

function follow(value: AgentBatchUpgradeJob, signal: AbortSignal): void {
  job.value = value;
  warning.value = "";
  if (value.status !== "running") return;
  pollTimer = window.setTimeout(() => void poll(value.id, signal), 2000);
}

async function poll(jobId: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    const response = await api<AgentBatchUpgradeResponse>(batchUrl, { signal, mutationWait: false });
    if (signal.aborted) return;
    if (response.job?.id !== jobId) {
      job.value = null;
      warning.value = "主控已无法返回原任务，请刷新并核对节点版本。";
      return;
    }
    follow(response.job, signal);
    if (response.job.status === "completed") {
      dispatchToast("Agent 批量升级任务已完成", counts.value.failed ? "error" : "success");
    }
  } catch {
    if (signal.aborted) return;
    warning.value = "获取进度失败，正在重试。";
    pollTimer = window.setTimeout(() => void poll(jobId, signal), 3000);
  }
}

async function refresh(): Promise<void> {
  stopReading();
  reads = new AbortController();
  const { signal } = reads;
  loading.value = true;
  warning.value = "";
  statuses.value = [];
  job.value = null;
  try {
    const [statusResponse, jobResponse] = await Promise.all([
      api<AgentStatusResponse>("/api/agent/status", { signal, mutationWait: false }),
      api<AgentBatchUpgradeResponse>(batchUrl, { signal, mutationWait: false }),
    ]);
    if (signal.aborted) return;
    statuses.value = statusResponse.agents;
    if (jobResponse.job && matchesSelection(jobResponse.job)) follow(jobResponse.job, signal);
    else if (jobResponse.job?.status === "running") warning.value = "其他节点的批量升级正在执行，请等待完成后刷新。";
  } catch {
    if (!signal.aborted) warning.value = "无法读取 Agent 升级状态，请刷新后重试。";
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}

async function start(): Promise<void> {
  const signal = reads?.signal;
  if (!signal || signal.aborted || submitting.value || loading.value || warning.value || job.value?.status === "running") return;
  const nodes = selectedNodes.value.map(node => ({ nodeId: node.id }));
  if (!nodes.length || nodes.length !== nodeIds.value.length) {
    warning.value = "所选节点已变化，请关闭窗口并重新选择。";
    return;
  }
  // Capture this selection before any await. The controller owns the write
  // and chooses packages from its live registrations, even after we close.
  submitting.value = true;
  try {
    const response = await api<AgentBatchUpgradeResponse>(batchUrl, {
      method: "POST", timeoutMs: 30_000, body: JSON.stringify({ nodes }),
    });
    if (signal.aborted) return;
    if (response.job && matchesSelection(response.job)) follow(response.job, signal);
    else warning.value = "未能确认本次任务，请刷新后核对。";
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof ApiError && (error.unknownOutcome || error.code === "BATCH_UPGRADE_RUNNING")) {
      warning.value = "升级任务可能已启动，请刷新后核对。";
    } else {
      dispatchToast(error instanceof Error ? error.message : "批量升级启动失败", "error");
    }
  } finally {
    submitting.value = false;
    if (signal.aborted && dialog.value?.open) void refresh();
  }
}

function open(event: CustomEvent<{ nodeIds: string[] }>): void {
  nodeIds.value = [...new Set(event.detail.nodeIds)];
  if (!dialog.value?.open) dialog.value?.showModal();
  void refresh();
}

function close(): void {
  stopReading();
  dialog.value?.close();
}

const labels = { pending: "等待中", running: "升级中", success: "成功", failed: "失败", skipped: "已跳过" };

onMounted(() => window.addEventListener("birdbox:agent-batch-upgrade", open));
onBeforeUnmount(() => {
  stopReading();
  window.removeEventListener("birdbox:agent-batch-upgrade", open);
});
</script>

<template>
  <dialog ref="dialog" class="editor-dialog batch-upgrade-dialog" aria-labelledby="batchUpgradeTitle" @cancel.prevent="close">
    <div class="dialog-head"><span class="dialog-icon">↑</span><div><p class="eyebrow">Agent 运维</p><h2 id="batchUpgradeTitle">批量升级 Agent</h2></div></div>
    <p class="dialog-note">主控按顺序升级，离线或已是最新版本的节点将跳过。关闭窗口不会中断已提交的任务。</p>
    <p v-if="warning" class="dialog-note" role="alert">{{ warning }}</p>
    <p v-if="loading" class="dialog-note" role="status">正在读取升级状态…</p>
    <div v-else-if="!job" class="batch-upgrade-list">
      <div v-for="node in selectedNodes" :key="node.id" class="batch-upgrade-row">
        <span>{{ node.name }}</span>
        <span :class="connected.has(node.id) ? 'ready' : 'muted'">{{ connected.has(node.id) ? 'Agent 在线' : 'Agent 离线' }}</span>
      </div>
    </div>
    <template v-else>
      <div class="batch-upgrade-summary">
        <span>成功 {{ counts.success }}</span><span>失败 {{ counts.failed }}</span><span>跳过 {{ counts.skipped }}</span>
        <span v-if="counts.running || counts.pending">剩余 {{ counts.running + counts.pending }}</span>
      </div>
      <p v-if="job.currentNodeId" class="dialog-note">正在升级 {{ nodesById.get(job.currentNodeId)?.name ?? job.currentNodeId }}</p>
      <div class="batch-upgrade-list">
        <div v-for="item in job.items" :key="item.nodeId" class="batch-upgrade-row">
          <span>{{ nodesById.get(item.nodeId)?.name ?? item.nodeId }}</span>
          <span :class="`batch-state-${item.status}`">{{ labels[item.status] }}<small v-if="item.error"> · {{ item.error }}</small></span>
        </div>
      </div>
    </template>
    <div class="dialog-actions">
      <button class="secondary-button" type="button" @click="close">{{ job?.status === 'running' ? '关闭，后台继续' : job || submitting ? '关闭' : '取消' }}</button>
      <button v-if="warning && !job" class="primary-button" type="button" @click="refresh">刷新状态</button>
      <button v-else-if="job?.status !== 'running'" class="primary-button" type="button" :disabled="submitting || loading || !selectedNodes.length" @click="start">
        {{ submitting ? '正在提交…' : job ? '再次批量升级' : '开始批量升级' }}
      </button>
    </div>
  </dialog>
</template>

<style scoped>
.batch-upgrade-dialog { max-width: 620px; width: min(calc(100vw - 32px), 620px); padding: 22px; }
.batch-upgrade-list { display: grid; gap: 6px; margin: 16px 0; max-height: min(48dvh, 320px); overflow: auto; overscroll-behavior: contain; }
.batch-upgrade-row { min-width: 0; display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 6px; }
.batch-upgrade-row > span:first-child { min-width: 0; overflow: hidden; color: var(--ink); font-size: 12px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.batch-upgrade-row > span:last-child { max-width: 62%; flex: 0 0 auto; text-align: right; overflow-wrap: anywhere; }
.batch-upgrade-row small { display: block; margin-top: 3px; color: var(--muted); font-size: 10px; font-weight: 500; line-height: 1.45; white-space: normal; }
.batch-upgrade-summary { display: flex; flex-wrap: wrap; gap: 8px 16px; margin: 14px 0; font-variant-numeric: tabular-nums; }
.batch-upgrade-summary span { min-width: 70px; padding: 5px 8px; border-radius: 5px; background: var(--surface-soft); font-size: 11px; }
.batch-state-pending, .batch-state-running { color: var(--accent); font-weight: 700; }
.batch-state-success, .ready { color: var(--green); font-weight: 700; }
.batch-state-failed { color: var(--red); font-weight: 700; }
.batch-state-skipped, .muted { color: var(--amber); font-weight: 700; }
@media (max-width: 600px) {
  .batch-upgrade-dialog { width: calc(100vw - 16px); max-height: calc(100dvh - 16px); padding: 16px; }
  .batch-upgrade-dialog .dialog-head { align-items: flex-start; }
  .batch-upgrade-list { max-height: min(42dvh, 280px); }
  .batch-upgrade-row { align-items: stretch; flex-direction: column; gap: 6px; }
  .batch-upgrade-row > span:last-child { max-width: none; text-align: left; }
  .batch-upgrade-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .batch-upgrade-dialog .dialog-actions { display: grid; grid-template-columns: 1fr; }
  .batch-upgrade-dialog .dialog-actions > button { width: 100%; }
}
</style>
