<script setup lang="ts">
import FormHeader from "../shared/FormHeader.vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import type { AgentBatchUpgradeJob, AgentBatchUpgradeResponse, AgentStatusResponse } from "@birdbox/contracts/api";
import { MAX_BATCH_AGENTS, upgradeJob } from "@birdbox/contracts/agent-upgrades";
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
const notice = ref("");
let previousJob: string | undefined;
let failedReads = 0;
let followUntil = 0;
let pollTimer: number | null = null;
let reads: AbortController | undefined;

const nodesById = computed(() => new Map(dashboard.value?.inventory.nodes.map(node => [node.id, node])));
const selectedNodes = computed(() => nodeIds.value.flatMap(id => {
  const node = nodesById.value.get(id);
  return node?.transport === "agent" ? [node] : [];
}));
const connected = computed(() => new Set(statuses.value.filter(agent => agent.connected).map(agent => agent.nodeId)));
const counts = computed(() => {
  const summary = { success: 0, failed: 0, skipped: 0, running: 0, pending: 0, verifying: 0, unconfirmed: 0 };
  for (const item of job.value?.items ?? []) summary[item.status]++;
  return summary;
});

function stopReading(): void {
  reads?.abort();
  reads = undefined;
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
}

function follow(value: AgentBatchUpgradeJob, signal: AbortSignal): void {
  if (!upgradeJob(value, nodeIds.value)
      || (job.value && (job.value.id !== value.id || job.value.targetVersion !== value.targetVersion))) {
    job.value = null;
    warning.value = "返回的节点或升级状态不符合本次任务，请刷新后核对运行版本。";
    return;
  }
  if (!job.value) followUntil = Date.now() + 15 * 60_000;
  failedReads = 0;
  job.value = value;
  warning.value = "";
  if (value.status !== "running") return;
  if (Date.now() > followUntil) {
    warning.value = "已暂停自动查询，后台升级仍可能继续。请刷新状态核对。";
    return;
  }
  pollTimer = window.setTimeout(() => void poll(value.id, signal), 2000);
}

async function poll(jobId: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    const response = await api<AgentBatchUpgradeResponse>(batchUrl, { signal, mutationWait: false });
    if (signal.aborted) return;
    if (response.upgradeWarning) {
      job.value = null;
      warning.value = response.upgradeWarning;
      return;
    }
    if (response.job?.id !== jobId) {
      job.value = null;
      warning.value = "主控已无法返回原任务，请刷新并核对节点版本。";
      return;
    }
    follow(response.job, signal);
    if (job.value?.status === "completed") {
      const summary = counts.value;
      dispatchToast(`批次已结束，已上线 ${summary.success}，失败 ${summary.failed}，待核实 ${summary.unconfirmed}，跳过 ${summary.skipped}`,
        summary.failed || summary.unconfirmed ? "error" : "success");
    }
  } catch {
    if (signal.aborted) return;
    if (++failedReads >= 3) {
      warning.value = "连续读取失败，已暂停自动查询。请刷新状态并核对运行版本。";
      return;
    }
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
  if (nodeIds.value.length > MAX_BATCH_AGENTS) {
    warning.value = `每批最多 ${MAX_BATCH_AGENTS} 个 Agent，请关闭窗口并减少选择。`;
    loading.value = false;
    return;
  }
  try {
    const [statusResponse, jobResponse] = await Promise.all([
      api<AgentStatusResponse>("/api/agent/status", { signal, mutationWait: false }),
      api<AgentBatchUpgradeResponse>(batchUrl, { signal, mutationWait: false }),
    ]);
    if (signal.aborted) return;
    if (!Array.isArray(statusResponse.agents) || statusResponse.agents.some(item => !item?.nodeId || typeof item.connected !== "boolean")) {
      throw new Error("无法核实 Agent 在线状态");
    }
    statuses.value = statusResponse.agents;
    const latest = jobResponse.job;
    if (jobResponse.upgradeWarning || statusResponse.upgradeWarning) {
      warning.value = jobResponse.upgradeWarning || statusResponse.upgradeWarning || "无法读取升级记录";
    } else if (latest !== null && !upgradeJob(latest)) {
      warning.value = "返回的任务记录不完整，请刷新并核对运行版本。";
    } else if (latest && latest.id !== previousJob && upgradeJob(latest, nodeIds.value)) {
      notice.value = "";
      previousJob = undefined;
      follow(latest, signal);
    } else if (latest?.status === "running") {
      warning.value = "其他节点的批量升级正在执行，请等待完成后刷新。";
    }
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
  if (!nodes.length || nodes.length !== nodeIds.value.length || nodes.length > MAX_BATCH_AGENTS) {
    warning.value = "所选节点已变化，请关闭窗口并重新选择。";
    return;
  }
  // Capture this selection before any await. The controller owns the write
  // and chooses packages from its live registrations, even after we close.
  if (notice.value && !window.confirm("上次提交结果未确认。已核对所选节点的运行版本并确认要启动新的升级任务？")) return;
  previousJob = job.value?.id ?? previousJob;
  job.value = null;
  notice.value = "";
  submitting.value = true;
  try {
    const response = await api<AgentBatchUpgradeResponse>(batchUrl, {
      method: "POST", timeoutMs: 30_000, body: JSON.stringify({ nodes }),
    });
    if (signal.aborted) return;
    if (response.job && response.job.id !== previousJob) {
      previousJob = undefined;
      follow(response.job, signal);
    } else {
      notice.value = "只看到之前的任务。本次提交结果待核实，请先核对运行版本。";
      warning.value = "未能确认本次任务，请刷新后核对。";
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof ApiError && (error.unknownOutcome || error.status === 409)) {
      notice.value = "本次提交结果待核实。若刷新后仍未查到新任务，请先核对所选节点的运行版本。";
      warning.value = "升级任务可能已启动，请刷新后核对。";
    } else {
      warning.value = error instanceof Error ? error.message : "批量升级启动失败";
    }
  } finally {
    submitting.value = false;
    if (signal.aborted && dialog.value?.open) void refresh();
  }
}

function open(event: CustomEvent<{ nodeIds: string[] }>): void {
  const selected = [...new Set(event.detail.nodeIds)];
  if (selected.length !== nodeIds.value.length || selected.some(id => !nodeIds.value.includes(id))) {
    previousJob = undefined;
    notice.value = "";
  }
  nodeIds.value = selected;
  if (!dialog.value?.open) dialog.value?.showModal();
  void refresh();
}

function close(): void {
  stopReading();
  dialog.value?.close();
}

const labels = { pending: "等待中", running: "升级中", verifying: "文件已替换，等待重新注册", success: "目标版本已上线", failed: "失败", skipped: "已跳过", unconfirmed: "待核实" };

onMounted(() => window.addEventListener("birdbox:agent-batch-upgrade", open));
onBeforeUnmount(() => {
  stopReading();
  window.removeEventListener("birdbox:agent-batch-upgrade", open);
});
</script>

<template>
  <dialog ref="dialog" class="editor-dialog form-dialog batch-upgrade-dialog" aria-labelledby="batchUpgradeTitle" @cancel.prevent="close">
    <FormHeader title-id="batchUpgradeTitle" title="批量升级 Agent" icon="arrowUp" close-label="返回节点列表" @close="close">
      关闭窗口不会中断已提交的任务。
    </FormHeader>
    <div class="form-body">
      <p class="dialog-note">每批最多 {{ MAX_BATCH_AGENTS }} 个节点。主控按顺序升级，跳过离线或已是最新版本的节点。目标版本重新注册后才计为成功。</p>
      <p v-if="warning" class="dialog-note" role="alert">{{ warning }}</p>
      <p v-else-if="notice" class="dialog-note" role="status">{{ notice }}</p>
      <p v-if="loading" class="dialog-note" role="status">正在读取升级状态…</p>
      <div v-else-if="!job" class="batch-upgrade-list">
        <div v-for="node in selectedNodes" :key="node.id" class="batch-upgrade-row">
          <span>{{ node.name }}</span>
          <span :class="connected.has(node.id) ? 'ready' : 'muted'">{{ connected.has(node.id) ? 'Agent 在线' : 'Agent 离线' }}<small v-if="connected.has(node.id)">{{ statuses.find(item => item.nodeId === node.id)?.agentVersion }}</small></span>
        </div>
      </div>
      <template v-else>
        <p class="dialog-note">目标版本 {{ job.targetVersion }} · 任务 {{ job.id }}</p>
        <div class="batch-upgrade-summary">
          <span>成功 {{ counts.success }}</span><span>失败 {{ counts.failed }}</span><span>跳过 {{ counts.skipped }}</span>
          <span>待核实 {{ counts.unconfirmed }}</span>
          <span v-if="job.status === 'running'">剩余 {{ counts.running + counts.pending + counts.verifying }}</span>
        </div>
        <p v-if="job.currentNodeId" class="dialog-note">正在升级 {{ nodesById.get(job.currentNodeId)?.name ?? job.currentNodeId }}</p>
        <div class="batch-upgrade-list">
          <div v-for="item in job.items" :key="item.nodeId" class="batch-upgrade-row">
            <span>{{ nodesById.get(item.nodeId)?.name ?? item.nodeId }}</span>
            <span :class="`batch-state-${item.status}`">{{ labels[item.status] }}<small v-if="item.error"> · {{ item.error }}</small></span>
          </div>
        </div>
      </template>
    </div>
    <div class="dialog-actions form-footer">
      <button class="secondary-button" type="button" @click="close">{{ job?.status === 'running' ? '关闭，后台继续' : job || submitting ? '关闭' : '取消' }}</button>
      <button v-if="warning" class="primary-button" type="button" :disabled="submitting || loading" @click="refresh">刷新状态</button>
      <button v-else-if="job?.status !== 'running'" class="primary-button" type="button" :disabled="submitting || loading || !selectedNodes.length" @click="start">
        {{ submitting ? '正在提交…' : job ? '再次批量升级' : '开始批量升级' }}
      </button>
    </div>
  </dialog>
</template>

<style scoped>
.batch-upgrade-list { display: grid; gap: 6px; margin: 16px 0;  }
.batch-upgrade-row { min-width: 0; display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 6px; }
.batch-upgrade-row > span:first-child { min-width: 0; overflow: hidden; color: var(--ink); font-size: 12px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.batch-upgrade-row > span:last-child { max-width: 62%; flex: 0 0 auto; text-align: right; overflow-wrap: anywhere; }
.batch-upgrade-row small { display: block; margin-top: 3px; color: var(--muted); font-size: 10px; font-weight: 500; line-height: 1.45; white-space: normal; }
.batch-upgrade-summary { display: flex; flex-wrap: wrap; gap: 8px 16px; margin: 14px 0; font-variant-numeric: tabular-nums; }
.batch-upgrade-summary span { min-width: 70px; padding: 5px 8px; border-radius: 5px; background: var(--surface-soft); font-size: 11px; }
.batch-state-pending, .batch-state-running { color: var(--accent); font-weight: 700; }
.batch-state-success, .ready { color: var(--accent); font-weight: 700; }
.batch-state-failed { color: var(--red); font-weight: 700; }
.batch-state-skipped, .batch-state-verifying, .batch-state-unconfirmed, .muted { color: var(--amber); font-weight: 700; }
.batch-upgrade-dialog .dialog-note { overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .batch-upgrade-row { align-items: stretch; flex-direction: column; gap: 6px; }
  .batch-upgrade-row > span:last-child { max-width: none; text-align: left; }
  .batch-upgrade-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
