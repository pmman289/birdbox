<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, ref, useTemplateRef } from "vue";
import type { IbgpDomainPreviewResponse } from "@birdbox/contracts/api";
import type { Inventory } from "@birdbox/contracts/inventory";
import FormHeader from "../shared/FormHeader.vue";
import ConfigDiff from "../shared/ConfigDiff.vue";
import IbgpPairSummary from "./IbgpPairSummary.vue";

const props = defineProps<{
  reviewed: IbgpDomainPreviewResponse | null;
  removals: string[];
  pending: boolean;
  error: string;
  saving: boolean;
  conflict: boolean;
  changed: boolean;
  inventory: Inventory | null;
}>();
const emit = defineEmits<{ close: []; apply: [] }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const intent = computed(() => {
  if (!props.reviewed?.valid) return "pending";
  if (!props.reviewed.affectedNodeIds.length) return props.changed ? "metadata" : "unchanged";
  return props.changed ? "apply" : "redistribute";
});
const pairs = computed(() => {
  const review = props.reviewed;
  if (!review?.valid) return [];
  const sides = new Map(review.sides.map(side => [side.session.id, side]));
  const targets = new Set(review.affectedNodeIds);
  return review.domain.adjacencies.flatMap(edge => {
    const left = sides.get(edge.leftSessionId), right = sides.get(edge.rightSessionId);
    return left && right && (targets.has(left.nodeId) || targets.has(right.nodeId)) ? [{ id: edge.id, left, right }] : [];
  });
});

// Cancelling a check clears the parent's pending state immediately.
const cancelling = ref(false);
function requestClose() {
  if (props.saving) return;
  cancelling.value = props.pending;
  emit("close");
}

defineExpose({
  open() {
    cancelling.value = false;
    showDialog(dialog.value);
  },
  close() { closeDialog(dialog.value, () => { cancelling.value = false; }); },
});
</script>

<template>
  <dialog ref="dialog" class="editor-dialog form-dialog ibgp-review-dialog" aria-labelledby="ibgpReviewTitle" @cancel.prevent="requestClose">
    <FormHeader title-id="ibgpReviewTitle" title="保存前预检" icon="network" :busy="saving" @close="requestClose">
      iBGP 只检查和下发生成配置发生变化的节点。
    </FormHeader>
    <div class="form-body">
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-if="pending || cancelling" class="ibgp-status-notice" role="status">正在检查实际受影响节点的候选配置…</p>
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
          <p v-if="intent === 'unchanged'">表单和生成配置均未变化。无需保存，本次未下发，也未核对运行态。</p>
          <p v-if="intent === 'metadata'">未检测到节点配置变化，本次只保存 iBGP 域元数据。不会向节点下发。</p>
          <p v-if="intent === 'redistribute'">表单未改，重新生成的配置文本存在差异。请核对下方差异和范围。运行态仍需单独检查。</p>
        </div>
        <template v-if="inventory">
          <IbgpPairSummary v-for="pair in pairs" :key="pair.id" readonly :inventory="inventory"
            :left="pair.left.session" :right="pair.right.session" :left-name="pair.left.nodeName" :right-name="pair.right.nodeName" />
        </template>
        <div v-if="reviewed.configs?.length" class="ibgp-review-list">
          <details v-for="item in reviewed.configs" :key="item.nodeId" :open="!item.validation.ok">
            <summary>{{ item.nodeName }} · {{ item.validation.ok ? '预检通过' : '预检失败' }}</summary>
            <p v-if="!item.validation.ok" class="form-error">{{ item.validation.stderr || item.validation.stdout }}</p>
            <ConfigDiff :config="item.config" :diff="item.diff || '配置无变化'" />
            <details v-if="item.config">
              <summary>查看节点候选配置</summary>
              <pre>{{ item.config }}</pre>
            </details>
          </details>
        </div>
      </template>
    </div>
    <div class="dialog-actions form-footer">
      <button class="secondary-button" type="button" :disabled="saving" @click="requestClose">{{ pending || cancelling ? '取消预检' : '取消' }}</button>
      <button class="primary-button" type="button"
        :disabled="saving || pending || !reviewed?.valid || conflict || intent === 'unchanged'" @click="emit('apply')">
        {{ saving ? '正在保存' : intent === 'unchanged' ? '无变更' : intent === 'metadata' ? '仅保存域信息'
          : (intent === 'redistribute' ? '重新下发' : '确认应用') + (reviewed ? ` · ${reviewed.affectedNodeIds.length} 个节点` : '') }}
      </button>
    </div>
  </dialog>
</template>
