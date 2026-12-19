<script setup lang="ts">
import type { IbgpPreviewSide } from "@birdbox/contracts/api";

defineProps<{
  nodeName: string;
  preview: IbgpPreviewSide | null;
  pending: boolean;
}>();
</script>

<template>
  <details class="ibgp-preview-section">
    <summary>查看 {{ nodeName }} 的候选配置</summary>
    <p v-if="pending" role="status" class="field-help">正在预检当前草稿…</p>
    <p v-else-if="!preview" class="field-help">点击“保存域”预检当前草稿，确认应用后才会下发配置。</p>
    <template v-else>
      <div class="tabs ibgp-preview-tabs">
        <strong>会话配置</strong>
        <span>{{ preview.validation.ok ? "检查通过" : "检查失败" }}</span>
      </div>
      <div class="tab-panels ibgp-preview-panels">
        <pre class="tab-panel active">{{ preview.config || "# 当前草稿未生成此会话的配置" }}</pre>
      </div>
      <small v-if="!preview.validation.ok" class="ibgp-preview-error">{{
        preview.validation.stderr || preview.validation.stdout
      }}</small>
    </template>
  </details>
</template>
