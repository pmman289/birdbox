<script setup lang="ts">
import { useTemplateRef } from "vue";
import type { IbgpDomainPreviewResponse } from "@birdbox/contracts/api";
import FormHeader from "../shared/FormHeader.vue";

const props = defineProps<{
  reviewed: IbgpDomainPreviewResponse | null;
  removals: string[];
  pending: boolean;
  error: string;
  saving: boolean;
  conflict: boolean;
}>();
const emit = defineEmits<{ close: []; apply: [] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");

function requestClose() {
  if (!props.saving) emit("close");
}

defineExpose({
  open() { if (!dialog.value?.open) dialog.value?.showModal(); },
  close() { if (dialog.value?.open) dialog.value.close(); },
});
</script>

<template>
  <dialog ref="dialog" class="editor-dialog form-dialog ibgp-review-dialog" aria-labelledby="ibgpReviewTitle" @cancel.prevent="requestClose">
    <FormHeader title-id="ibgpReviewTitle" title="保存前预检" icon="network" :busy="saving" @close="requestClose">
      iBGP 只检查和下发生成配置发生变化的节点。
    </FormHeader>
    <div class="form-body">
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-if="pending" class="ibgp-status-notice" role="status">正在检查实际受影响节点的候选配置…</p>
      <template v-else-if="reviewed">
        <div class="ibgp-review-affected">
          <strong>受影响节点 {{ reviewed.affectedNodeIds.length }}</strong>
          <span v-if="reviewed.valid && reviewed.unchangedNodeIds?.length"> · 配置无变化 {{ reviewed.unchangedNodeIds.length }}</span>
          <p v-if="reviewed.valid && removals.length" class="field-help">
            将从域中移除 {{ removals.length }} 个成员，保留受管节点。{{ removals.join("、") }}
          </p>
          <div v-if="reviewed.configs?.length" class="ibgp-review-node-list">
            <span v-for="item in reviewed.configs" :key="item.nodeId">{{ item.nodeName }}</span>
          </div>
          <p v-else-if="reviewed.valid">未检测到节点配置变化，本次只保存 iBGP 域元数据。</p>
        </div>
        <div v-if="reviewed.configs?.length" class="ibgp-review-list">
          <details v-for="item in reviewed.configs" :key="item.nodeId" :open="!item.validation.ok">
            <summary>{{ item.nodeName }} · {{ item.validation.ok ? '预检通过' : '预检失败' }}</summary>
            <p v-if="!item.validation.ok" class="form-error">{{ item.validation.stderr || item.validation.stdout }}</p>
            <pre>{{ item.diff || "配置无变化" }}</pre>
            <details v-if="item.config">
              <summary>查看节点候选配置</summary>
              <pre>{{ item.config }}</pre>
            </details>
          </details>
        </div>
      </template>
    </div>
    <div class="dialog-actions form-footer">
      <button class="secondary-button" type="button" :disabled="saving" @click="requestClose">{{ pending ? '取消预检' : '取消' }}</button>
      <button class="primary-button" type="button" :disabled="saving || pending || !reviewed || !reviewed.valid || conflict" @click="emit('apply')">{{ saving ? '正在应用' : `确认应用${reviewed ? ` · ${reviewed.affectedNodeIds.length} 个节点` : ''}` }}</button>
    </div>
  </dialog>
</template>
