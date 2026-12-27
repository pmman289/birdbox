<script setup lang="ts">
import FormHeader from "../shared/FormHeader.vue";
import UiIcon from "../shared/UiIcon.vue";
import BatchUpgradeReport from "./BatchUpgradeReport.vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import type { AgentBatchUpgradeJob, AgentBatchUpgradeResponse, AgentStatusResponse } from "@birdbox/contracts/api";
import { MAX_BATCH_AGENTS, upgradeJob } from "@birdbox/contracts/agent-upgrades";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";

const batchUrl = "/api/agent/upgrades/batch";
const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const nodeIds = ref<string[]>([]);
const statuses = ref<AgentStatusResponse["agents"]>([]);
const targetVersion = ref("");
const checking = ref(false);
const checkedAt = ref("");
const checkError = ref("");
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
const registrations = computed(() => new Map(statuses.value.map(item => [item.nodeId, item])));
const selected = computed(() => selectedNodes.value.map(node => {
  const registration = registrations.value.get(node.id);
  return { node, registration, current: !!registration?.connected && registration.agentVersion === targetVersion.value };
}));
const online = computed(() => selected.value.filter(item => item.registration?.connected).length);

function applyStatus(response: AgentStatusResponse): void {
  if (!Array.isArray(response.agents)
    || (response.targetVersion !== undefined && (typeof response.targetVersion !== "string" || !response.targetVersion.trim()))
    || (targetVersion.value && !response.targetVersion)
    || response.agents.some(item => typeof item?.nodeId !== "string" || !item.nodeId.trim() || typeof item.connected !== "boolean"
      || (item.connected && (typeof item.agentVersion !== "string" || !item.agentVersion.trim())))
    || new Set(response.agents.map(item => item.nodeId)).size !== response.agents.length) {
    throw new Error("无法核实 Agent 在线状态");
  }
  statuses.value = response.agents;
  targetVersion.value = typeof response.targetVersion === "string" ? response.targetVersion : "";
}

// A manual service restart can resolve a version mismatch after the job
// ended. Keep that later observation separate from the original receipt.
async function checkVersions(beforeRetry = false): Promise<boolean> {
  const signal = reads?.signal;
  if (!signal || signal.aborted || checking.value || job.value?.status !== "completed") return false;
  checking.value = true;
  checkedAt.value = "";
  checkError.value = "";
  try {
    const response = await api<AgentStatusResponse>("/api/agent/status", { signal, mutationWait: false });
    if (signal.aborted) return false;
    applyStatus(response);
    checkedAt.value = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    if (response.upgradeWarning) warning.value = response.upgradeWarning;
    return !response.upgradeWarning;
  } catch {
    if (!signal.aborted) checkError.value = beforeRetry
      ? "无法核实运行版本，未重新提交。请核对后重试。"
      : "无法核实运行版本，仍显示本批次的原始结果。";
    return false;
  } finally {
    if (!signal.aborted) checking.value = false;
  }
}

function stopReading(): void {
  reads?.abort();
  reads = undefined;
  checking.value = false;
  checkedAt.value = "";
  checkError.value = "";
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
  targetVersion.value = "";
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
    applyStatus(statusResponse);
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
  if (!signal || signal.aborted || checking.value || submitting.value || loading.value || warning.value || job.value?.status === "running") return;
  // A controller update can change its target while a historical batch is open.
  // Re-read it immediately before asking for approval and never post on a failed read.
  const prior = job.value;
  if (prior && !(await checkVersions(true))) return;
  if (signal.aborted || prior !== job.value) return;
  const nodes = selectedNodes.value.map(node => ({ nodeId: node.id }));
  if (!nodes.length || nodes.length !== nodeIds.value.length || nodes.length > MAX_BATCH_AGENTS) {
    warning.value = "所选节点已变化，请关闭窗口并重新选择。";
    return;
  }
  // The controller owns the write and chooses packages from live registrations.
  if (notice.value && !window.confirm("上次提交结果未确认。已核对所选节点的运行版本并确认要启动新的升级任务？")) return;
  if (prior) {
    const failed = prior.items.some(item => item.status === "failed" || item.status === "unconfirmed");
    const changed = targetVersion.value && prior.targetVersion !== targetVersion.value;
    if (changed || failed) {
      const message = [
        failed && "上批有节点失败或待核实，请核对运行版本。",
        changed && `原批次目标 ${prior.targetVersion}，当前主控目标 ${targetVersion.value}。`,
        `确认按当前主控目标对原选的全部 ${nodes.length} 个节点重新提交？`,
      ].filter(Boolean).join("\n");
      if (!window.confirm(message)) return;
    }
  }
  previousJob = job.value?.id ?? previousJob;
  job.value = null;
  checkedAt.value = "";
  checkError.value = "";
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

onMounted(() => window.addEventListener("birdbox:agent-batch-upgrade", open));
onBeforeUnmount(() => {
  stopReading();
  window.removeEventListener("birdbox:agent-batch-upgrade", open);
});
</script>

<template>
  <dialog ref="dialog" class="editor-dialog form-dialog batch-upgrade-dialog" aria-labelledby="batchUpgradeTitle" @cancel.prevent="close">
    <FormHeader title-id="batchUpgradeTitle" title="批量升级 Agent" icon="arrowUp" close-label="返回节点列表" @close="close">
      {{ job?.status === 'completed' ? `筛选仅影响显示，再次升级会提交全部 ${job.items.length} 台。` : '关闭窗口不会中断已提交的任务。' }}
    </FormHeader>
    <div class="form-body batch-content">
      <div v-if="warning || checkError || notice" class="batch-warning" :role="warning || checkError ? 'alert' : 'status'">
        <UiIcon name="warning" :size="17" />{{ warning || checkError || notice }}
      </div>
      <p v-if="loading || submitting" class="batch-loading" role="status">
        <UiIcon name="refresh" />{{ loading ? '正在读取升级状态…' : '正在提交升级任务…' }}
      </p>
      <BatchUpgradeReport v-else-if="job" :key="job.id" :job="job" :registrations="registrations"
        :checking="checking" :checked-at="checkedAt" :controller-version="targetVersion"
        :nodes="nodesById" @check="checkVersions" />
      <template v-else-if="!warning">
        <section class="batch-summary">
          <div class="batch-title">
            <h3>已选 {{ selected.length }} 个节点</h3>
            <span v-if="targetVersion">目标版本 <code>{{ targetVersion }}</code></span>
          </div>
          <p class="batch-caption">主控逐台升级，跳过离线或已是目标版本的节点。Agent 以目标版本重新注册后才计为成功。每批最多 {{ MAX_BATCH_AGENTS }} 台。</p>
        </section>
        <div class="batch-list" tabindex="0" role="region" aria-label="所选节点及运行版本">
          <div v-for="({ node, registration, current }, index) in selected" :key="node.id" class="batch-row">
            <span class="batch-number">{{ index + 1 }}</span>
            <strong>{{ node.name }}</strong>
            <div class="batch-detail">
              <span v-if="registration?.connected"><code>{{ registration.agentVersion }}</code>
                <span v-if="registration.architecture"> · {{ registration.architecture }}</span>
              </span>
              <span v-else>离线节点将跳过</span>
            </div>
            <span v-if="registration?.connected" class="batch-state" :class="current ? 'skipped' : 'success'">
              <UiIcon name="check" :size="15" />{{ current ? '已是目标版本' : 'Agent 在线' }}
            </span>
            <span v-else class="batch-state skipped"><UiIcon name="minus" :size="15" />Agent 离线</span>
          </div>
        </div>
      </template>
    </div>
    <div class="dialog-actions form-footer">
      <span v-if="!loading && !submitting && !warning && !job" class="batch-count">在线 {{ online }} / {{ selected.length }}</span>
      <span v-else-if="job?.status === 'completed'" class="batch-count">原批次 {{ job.items.length }} 个节点</span>
      <button class="secondary-button" type="button" @click="close">{{ job?.status === 'running' ? '关闭，后台继续' : job || submitting ? '关闭' : '取消' }}</button>
      <button v-if="warning" class="primary-button" type="button" :disabled="submitting || loading || checking" @click="refresh">刷新状态</button>
      <button v-else-if="job?.status !== 'running'" class="primary-button" type="button"
        :disabled="submitting || loading || checking || !selectedNodes.length" @click="start">
        <UiIcon name="arrowUp" :size="15" />
        {{ submitting ? '正在提交…' : job ? '再次批量升级' : '开始批量升级' }}
      </button>
    </div>
  </dialog>
</template>

<style src="./batch-upgrade.css"></style>
