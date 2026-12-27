<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import type { SourcePolicyRuntimeResponse } from "@birdbox/contracts/api";
import AuditRequest from "../audit/AuditRequest.vue";
import { api } from "./api-client";
import { ruleObservations, type FailureDetails } from "./deployment-failure";

const props = defineProps<{ report: FailureDetails; mapping?: string | null; allowPreview: boolean }>();
defineEmits<{ preview: [] }>();
const panel = ref<HTMLElement>();
const loading = ref(false);
const observations = shallowRef<Map<string, string>>();
const error = ref("");
const controller = new AbortController();
onBeforeUnmount(() => controller.abort());
onMounted(() => panel.value?.focus());

async function checkRules() {
  const id = props.mapping;
  if (!id || loading.value) return;
  loading.value = true;
  error.value = "";
  observations.value = undefined;
  try {
    const result = await api<SourcePolicyRuntimeResponse>(`/api/source-policies/${encodeURIComponent(id)}/runtime`,
      { signal: controller.signal, timeoutMs: 40_000 });
    if (!controller.signal.aborted && id === props.mapping) observations.value = ruleObservations(id, result);
  } catch {
    if (!controller.signal.aborted) error.value = "未取得可信的运行态，无法确认系统规则。";
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <section ref="panel" class="deployment-failure full-width" aria-label="逐节点部署结果" tabindex="-1">
    <strong>{{ report.restored ? "本次变更已回滚，草稿已保留" : "部署未确认，请逐台核对" }}</strong>
    <div v-for="row of report.rows" :key="row.id" class="deployment-node">
      <b>{{ row.name }}</b>
      <div>
        <span>{{ row.status }}</span>
        <span v-if="row.config">配置回滚 · {{ row.config }}</span>
        <span v-if="row.rules">系统规则回滚 · {{ row.rules }}</span>
        <span v-if="mapping">运行态复核 · {{ loading ? '核对中…' : observations
          ? observations.get(row.id) ?? '本次未返回此节点' : error || '尚未核对' }}</span>
      </div>
    </div>
    <div class="failure-actions">
      <button v-if="mapping" type="button" class="secondary-button" :disabled="loading" @click="checkRules">复核运行态规则</button>
      <button v-if="allowPreview && report.restored" type="button" class="secondary-button" :disabled="loading"
        @click="$emit('preview')">保留草稿并重新预检</button>
      <AuditRequest v-if="report.requestId" :request-id="report.requestId" />
    </div>
  </section>
</template>

<style scoped>
.deployment-failure {
  margin: 12px 0; padding: 14px; background: var(--surface-soft); border: 1px solid var(--line-strong);
  border-radius: var(--control-radius); overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; color: var(--ink);
}
.deployment-failure > strong { color: var(--amber-text); }
.deployment-node { display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 9px 0; border-bottom: 1px solid var(--line); }
.deployment-node b { flex: 1 1 120px; }
.deployment-node div { flex: 4 1 260px; display: grid; gap: 2px; }
.deployment-node span + span, .failure-actions { color: var(--muted); font-size: 12px; }
.failure-actions { margin-top: 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
</style>
