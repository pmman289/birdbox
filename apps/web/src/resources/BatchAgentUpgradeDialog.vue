<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import type { AgentBatchUpgradeResponse, AgentStatusResponse } from "@birdbox/contracts/api";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { api } from "../shared/api-client";
import { dispatchToast } from "../shared/events";

const dialog = ref<HTMLDialogElement | null>(null);
const nodeIds = ref<string[]>([]);
const statuses = ref<AgentStatusResponse["agents"]>([]);
const job = ref<AgentBatchUpgradeResponse["job"]>(null);
const pending = ref(false);
let pollTimer: number | null = null;
let pollSequence = 0;
let openSequence = 0;
const { dashboard } = useDashboardStore();

const selectedNodes = computed(() => (dashboard.value?.inventory.nodes ?? []).filter((node) => nodeIds.value.includes(node.id)));
const counts = computed(() => {
  const items = job.value?.items ?? [];
  return {
    success: items.filter((item) => item.status === "success").length,
    failed: items.filter((item) => item.status === "failed").length,
    skipped: items.filter((item) => item.status === "skipped").length,
    running: items.filter((item) => item.status === "running").length,
    pending: items.filter((item) => item.status === "pending").length,
  };
});

function arch(value: string | null): string {
  const key = String(value ?? "").toLowerCase();
  const mapped: Record<string, string> = { x64: "amd64", x86_64: "amd64", amd64: "amd64", aarch64: "arm64", arm64: "arm64", armv7l: "arm", armv7: "arm", arm: "arm", armv6l: "armv6", armv6: "armv6", armv5l: "armv5", armv5: "armv5", mips: "mips", mipsel: "mipsle", mipsle: "mipsle", mips64: "mips64", mips64el: "mips64le", mips64le: "mips64le", riscv64: "riscv64" };
  return mapped[key] ?? "";
}

function stopPolling(): void {
  pollSequence += 1;
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
}

function jobMatchesSelection(value: AgentBatchUpgradeResponse["job"]): boolean {
  return Boolean(value && value.items.some((item) => nodeIds.value.includes(item.nodeId)));
}

async function poll(sequence = pollSequence): Promise<void> {
  if (sequence !== pollSequence) return;
  try {
    const response = await api<AgentBatchUpgradeResponse>("/api/agent/upgrades/batch", { mutationWait: false });
    if (sequence !== pollSequence) return;
    if (response.job) job.value = response.job;
    if (job.value?.status === "running") pollTimer = window.setTimeout(() => void poll(sequence), 2000);
    else if (job.value) {
      await loadStatuses().catch(() => undefined);
      dispatchToast("Agent 批量升级任务已完成", counts.value.failed ? "error" : "success");
    }
  } catch {
    if (sequence === pollSequence) pollTimer = window.setTimeout(() => void poll(sequence), 3000);
  }
}

async function loadStatuses(): Promise<void> {
  const response = await api<AgentStatusResponse>("/api/agent/status", { mutationWait: false });
  statuses.value = response.agents;
}

async function start(): Promise<void> {
  if (!nodeIds.value.length || pending.value) return;
  pending.value = true;
  stopPolling();
  try {
    await loadStatuses();
    const agentMap = new Map(statuses.value.map((item) => [item.nodeId, item]));
    const nodes = [] as Array<{ nodeId: string; params: Record<string, unknown> }>;
    for (const node of selectedNodes.value) {
      const status = agentMap.get(node.id);
      if (status?.connected) {
        const architecture = arch(status.architecture);
        if (!architecture) throw new Error(`${node.name} 上报的架构不受支持，请先重新安装 Agent`);
        nodes.push({ nodeId: node.id, params: {} });
      } else {
        nodes.push({ nodeId: node.id, params: {} });
      }
    }
    const response = await api<AgentBatchUpgradeResponse>("/api/agent/upgrades/batch", { method: "POST", timeoutMs: 30_000, body: JSON.stringify({ nodes }) });
    job.value = response.job;
    void poll(pollSequence);
  } catch (error) {
    dispatchToast(error instanceof Error ? error.message : "批量升级启动失败", "error");
  } finally {
    pending.value = false;
  }
}

async function open(ids: string[]): Promise<void> {
  const requestSequence = ++openSequence;
  stopPolling();
  nodeIds.value = [...new Set(ids)];
  job.value = null;
  if (!dialog.value?.open) dialog.value?.showModal();
  try {
    const [statusResponse, jobResponse] = await Promise.all([
      api<AgentStatusResponse>("/api/agent/status", { mutationWait: false }),
      api<AgentBatchUpgradeResponse>("/api/agent/upgrades/batch", { mutationWait: false }),
    ]);
    if (requestSequence !== openSequence) return;
    statuses.value = statusResponse.agents;
    if (jobMatchesSelection(jobResponse.job)) {
      job.value = jobResponse.job;
      if (jobResponse.job?.status === "running") void poll(pollSequence);
    }
  } catch {
    if (requestSequence === openSequence) statuses.value = [];
  }
}

function close(): void {
  // Batch work lives in the controller. Closing only detaches this dialog
  // from polling; reopening the same node selection restores the job view.
  stopPolling();
  dialog.value?.close();
}

function nodeName(nodeId: string): string {
  return dashboard.value?.inventory.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;
}

function stateLabel(state: string): string {
  return ({ pending: "等待中", running: "升级中", success: "成功", failed: "失败", skipped: "已跳过" } as Record<string, string>)[state] ?? state;
}

function handleOpen(event: CustomEvent<{ nodeIds: string[] }>): void { void open(event.detail.nodeIds); }
const onBatchUpgrade = (event: Event): void => { handleOpen(event as CustomEvent<{ nodeIds: string[] }>); };
onMounted(() => window.addEventListener("birdbox:agent-batch-upgrade", onBatchUpgrade));
onBeforeUnmount(() => { openSequence += 1; stopPolling(); window.removeEventListener("birdbox:agent-batch-upgrade", onBatchUpgrade); });
</script>

<template>
  <dialog ref="dialog" class="editor-dialog batch-upgrade-dialog" aria-labelledby="batchUpgradeTitle" @cancel.prevent="close">
    <div class="dialog-head"><span class="dialog-icon">↑</span><div><p class="eyebrow">Agent 运维</p><h2 id="batchUpgradeTitle">批量升级 Agent</h2></div></div>
    <p class="dialog-note">升级任务按顺序执行，同时只允许一个节点下载发布包。离线节点会在队列中标记为跳过；关闭窗口不会中断后台升级。</p>
    <div v-if="!job" class="batch-upgrade-list"><div v-for="node in selectedNodes" :key="node.id" class="batch-upgrade-row"><span>{{ node.name }}</span><span :class="statuses.find((item) => item.nodeId === node.id)?.connected ? 'ready' : 'muted'">{{ statuses.find((item) => item.nodeId === node.id)?.connected ? 'Agent 在线' : 'Agent 离线' }}</span></div></div>
    <template v-else>
      <div class="batch-upgrade-summary"><span>成功 {{ counts.success }}</span><span>失败 {{ counts.failed }}</span><span>跳过 {{ counts.skipped }}</span><span v-if="counts.running || counts.pending">剩余 {{ counts.running + counts.pending }}</span></div>
      <p v-if="job.currentNodeId" class="dialog-note">当前节点：{{ nodeName(job.currentNodeId) }}（仅此节点占用下载带宽）</p>
      <div class="batch-upgrade-list"><div v-for="item in job.items" :key="item.nodeId" class="batch-upgrade-row"><span>{{ nodeName(item.nodeId) }}</span><span :class="`batch-state-${item.status}`">{{ stateLabel(item.status) }}<small v-if="item.error"> · {{ item.error }}</small></span></div></div>
    </template>
    <div class="dialog-actions"><button class="secondary-button" type="button" @click="close">{{ job?.status === 'running' ? '关闭，后台继续' : job?.status === 'completed' ? '关闭' : '取消' }}</button><button v-if="!job" class="primary-button" type="button" :disabled="pending || !selectedNodes.length" @click="start">{{ pending ? '正在准备…' : '开始批量升级' }}</button></div>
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
