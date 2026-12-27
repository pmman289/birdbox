<script setup lang="ts">
import type { ResourceEditKind } from "../shared/events";
import UiIcon, { type IconName } from "../shared/UiIcon.vue";
import { useDashboardStore } from "../dashboard/dashboard-store";

const { dashboard } = useDashboardStore();

const props = defineProps<{
  titleId: string;
  name?: string;
  protocol: string;
  icon: IconName;
  kind: ResourceEditKind;
  resourceId: string;
  loading: boolean;
  error: string;
  stale: boolean;
  refreshLabel?: string;
}>();
const emit = defineEmits<{ close: []; refresh: [] }>();

function edit() {
  const detail = { kind: props.kind, id: props.resourceId };
  emit("close");
  window.dispatchEvent(new CustomEvent("birdbox:resource-edit", { detail }));
}
</script>

<template>
  <header class="dialog-head protocol-dialog-head">
    <span class="dialog-icon"><UiIcon :name="icon" :size="21" /></span>
    <div>
      <p class="eyebrow">{{ protocol }} 运行态{{ dashboard?.simulated ? ' · 模拟数据' : '' }}</p>
      <h2 :id="titleId">{{ name || resourceId }}</h2>
      <p class="protocol-description"><slot /></p>
    </div>
    <button type="button" class="secondary-button compact-command protocol-close" @click="emit('close')">关闭</button>
  </header>
  <div class="protocol-runtime-toolbar">
    <slot name="scope" />
    <button class="secondary-button compact-command" type="button" :disabled="loading" @click="emit('refresh')">
      <UiIcon name="refresh" :size="15" />{{ loading ? '检查中…' : refreshLabel ?? '刷新协议状态' }}
    </button>
    <button class="secondary-button compact-command" type="button" :disabled="!name" @click="edit">
      <UiIcon name="edit" :size="15" />编辑配置
    </button>
  </div>
  <p v-if="error" class="runtime-message" role="alert">{{ error }}{{ stale ? '。下方保留上次结果，请核对检查时间。' : '' }}</p>
  <p v-else-if="loading" class="runtime-message" role="status">正在检查节点{{ stale ? '，下方为上次结果' : '' }}…</p>
</template>

<style src="./runtime.css"></style>
