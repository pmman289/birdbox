<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { api } from "../shared/api-client";
import {
  isRetirement, retirementSteps, retirementText, type Retirement,
} from "@birdbox/contracts/retirements";

const props = defineProps<{ requestId?: string; nodeId?: string; compact?: boolean }>();
const rows = shallowRef<Retirement[]>([]);
const filter = ref("");
const includeChecked = ref(false);
const loading = ref(false);
const pending = ref("");
const error = ref("");
const controller = new AbortController();
const visible = computed(() => rows.value.filter(entry => props.requestId
  || ((!filter.value || entry.nodeId === filter.value) && (includeChecked.value || !entry.checkedAt))));

async function load() {
  if (loading.value || pending.value) return;
  loading.value = true;
  error.value = "";
  try {
    const suffix = props.requestId ? "?requestId=" + encodeURIComponent(props.requestId) : "";
    const result = await api<{ entries: Retirement[] }>("/api/retirements" + suffix, { signal: controller.signal });
    if (!Array.isArray(result.entries) || result.entries.some(item => !isRetirement(item)
      || (props.requestId && props.requestId !== item.requestId) || (props.nodeId && props.nodeId !== item.nodeId))
      || new Set(result.entries.map(row => row.requestId)).size !== result.entries.length) throw new Error();
    rows.value = result.entries;
  } catch {
    rows.value = [];
    error.value = "未能读取对应的退役交接记录，请稍后重试。";
  } finally { loading.value = false; }
}

function download(entry: Retirement) {
  const link = document.createElement("a");
  const blob = new Blob(["\uFEFF" + retirementText(entry)], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = `birdbox-${entry.nodeId}-${entry.requestId}.txt`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function confirm(entry: Retirement) {
  if (pending.value || loading.value || entry.checkedAt) return;
  if (!window.confirm(`已在原主机逐项核对 ${entry.nodeId} 的交接清单？\n退役记录 ${entry.recordedAt}\n确认后会记录核对时间。本操作不会在主机上执行命令。`)) return;
  pending.value = entry.requestId;
  error.value = "";
  try {
    const result = await api<{ entry: Retirement }>(`/api/retirements/${entry.requestId}/confirm`, {
      method: "POST", body: JSON.stringify({ nodeId: entry.nodeId, confirmed: true }),
    });
    const item = result.entry;
    if (!isRetirement(item) || !item.checkedAt || item.nodeId !== entry.nodeId || item.requestId !== entry.requestId
      || item.recordedAt !== entry.recordedAt || item.managedConfig !== entry.managedConfig) throw new Error();
    rows.value = rows.value.map(row => row.requestId === item.requestId ? item : row);
    includeChecked.value = true;
    window.dispatchEvent(new Event("birdbox:retirement-checked"));
  } catch { error.value = "核对结果未确认，请刷新交接记录核实。"; }
  finally { pending.value = ""; }
}

function refresh() { if (!controller.signal.aborted) void load(); }
onMounted(() => {
  refresh();
  window.addEventListener("birdbox:retirement-checked", refresh);
});
onBeforeUnmount(() => {
  controller.abort();
  window.removeEventListener("birdbox:retirement-checked", refresh);
});
</script>

<template>
  <section class="handoff" aria-label="退役交接清单">
    <div v-if="!requestId" class="handoff-actions">
      <input v-model.trim="filter" type="search" aria-label="按节点 ID 查交接" placeholder="输入完整节点 ID" maxlength="128">
      <label><input v-model="includeChecked" type="checkbox"> 含已核对</label>
      <button type="button" class="secondary-button" :disabled="loading || !!pending" @click="load">刷新交接记录</button>
    </div>
    <p v-if="error" role="alert">{{ error }} <button type="button" class="secondary-button" @click="load">重试</button></p>
    <p v-if="loading" role="status">正在读取交接清单…</p>
    <p v-else-if="!error && !visible.length">{{ requestId ? '此请求没有可核实的交接记录。' : '没有符合条件的交接记录。' }}</p>
    <section v-for="entry in visible" :key="entry.requestId" class="handoff-item">
      <strong>{{ entry.nodeId }} · {{ entry.managedConfig === "cleared" ? "受管配置已清空" : "强制删除，配置需人工核对" }}</strong>
      <p>{{ entry.transport }} · {{ entry.deploymentMode }} · {{ new Date(entry.recordedAt).toLocaleString() }}</p>
      <p role="status">{{ entry.checkedAt ? "主机清理已人工核对 · " + new Date(entry.checkedAt).toLocaleString() : "主机清理待人工核对" }}</p>
      <ul v-if="!compact"><li v-for="step in retirementSteps(entry)" :key="step">{{ step }}</li></ul>
      <div class="handoff-actions">
        <button type="button" class="secondary-button" @click="download(entry)">导出交接清单</button>
        <button v-if="!compact && !entry.checkedAt" type="button" :disabled="!!pending || loading" class="secondary-button"
          @click="confirm(entry)">{{ pending === entry.requestId ? '记录中…' : '确认主机清理已核对' }}</button>
      </div>
    </section>
  </section>
</template>

<style scoped>
.handoff { margin-block: 12px; line-height: 1.6; overflow-wrap: anywhere; color: var(--ink); font-size: 13px; }
.handoff-item { padding: 14px; border: 1px solid var(--line); border-radius: var(--control-radius); margin-top: 10px; }
.handoff p { margin: 4px 0; color: var(--muted); }
.handoff-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-block: 8px; }
.handoff-actions input[type=search] { width: min(100%, 240px); }
.handoff-actions label { display: flex; gap: 6px; align-items: center; }
.handoff-actions input[type=checkbox] { width: 16px; height: 16px; }
.handoff ul { list-style: disc; padding-left: 22px; margin-block: 10px; }
.handoff li { display: list-item; }
</style>
