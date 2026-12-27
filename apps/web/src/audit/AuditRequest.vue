<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef } from "vue";
import type { AuditEntry } from "@birdbox/contracts/audit";
import { api } from "../shared/api-client";
import AuditInspector from "./AuditInspector.vue";
import { auditPath, readPage } from "./audit-model";

const props = defineProps<{ requestId: string }>();
const record = shallowRef<AuditEntry>();
const loading = ref(false);
const error = ref("");
const controller = new AbortController();
onBeforeUnmount(() => controller.abort());

async function open() {
  const id = props.requestId;
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  try {
    const path = auditPath({ search: id, actor: "", outcome: "" });
    const page = readPage(await api(path, { signal: controller.signal }));
    if (controller.signal.aborted || id !== props.requestId) return;
    record.value = page.events.find(entry => entry.requestId === id);
    if (!record.value) error.value = "尚未读到这条请求的审计记录，请稍后重试。";
  } catch {
    if (!controller.signal.aborted) error.value = "暂时无法读取审计记录，请稍后重试。";
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <button type="button" class="secondary-button" :disabled="loading" @click="open">{{ loading ? "查询中…" : "查看本次审计" }}</button>
  <small>请求编号 <code>{{ requestId }}</code></small>
  <span v-if="error" role="status">{{ error }}</span>
  <Teleport to="body">
    <AuditInspector v-if="record" :events="[record]" :index="0" :issues-only="false" @close="record = undefined" />
  </Teleport>
</template>

<style src="./audit.css"></style>
