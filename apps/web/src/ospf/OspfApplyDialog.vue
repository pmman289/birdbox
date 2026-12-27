<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import FormHeader from "../shared/FormHeader.vue";
import ConfigDiff from "../shared/ConfigDiff.vue";
import { ref, watch } from "vue";

import type { OspfApplyNode } from "./deployment-results";

const props = withDefaults(defineProps<{
  open: boolean;
  domainName: string;
  nodes: OspfApplyNode[];
  configs: Record<string, string>;
  changes: Record<string, string[]>;
  compared: number;
  pending?: boolean;
  error?: string;
  completed?: boolean;
  conflict?: boolean;
}>(), { pending: false, error: "", completed: false });

const emit = defineEmits<{
  close: [];
  confirm: [];
  retry: [];
  compare: [];
}>();

const dialog = ref<HTMLDialogElement | null>(null);
const statusLabel: Record<OspfApplyNode["status"], string> = {
  ready: "待应用",
  applying: "应用中",
  success: "已完成",
  failed: "失败",
  unknown: "结果未知",
  rolled_back: "已回滚",
  not_attempted: "未下发",
};

watch(() => props.open, (open) => {
  if (open) showDialog(dialog.value);
  else closeDialog(dialog.value);
}, { flush: "post" });

function close(): void {
  if (props.pending) return;
  closeDialog(dialog.value, () => emit("close"));
}
</script>

<template>
  <dialog ref="dialog" class="form-dialog ospf-apply-dialog" aria-labelledby="ospfApplyDialogTitle" @cancel.prevent="close">
    <FormHeader title-id="ospfApplyDialogTitle" title="应用 OSPF 配置" icon="topology" close-label="关闭 OSPF 应用确认" :busy="pending" @close="close">
      {{ domainName }} · {{ conflict ? "请核对最新配置" : "已完成服务端预检" }}
      <span v-if="!completed && !error && compared"> · 检查 {{ compared }} 台 · 更新 {{ nodes.length }} 台</span>
    </FormHeader>
    <div class="form-body">
      <div class="ospf-apply-copy">
        <strong v-if="nodes.length">{{ completed || error ? '执行结果' : pending ? '正在更新' : '即将更新' }} · {{ nodes.length }} 个节点</strong>
        <strong v-else>仅保存域信息</strong>
        <span v-if="nodes.length">应用会按节点执行检查、部署和重载。失败节点会显示原因并保留当前草稿。</span>
        <span v-else>节点配置没有变化，无需下发或重载 BIRD。</span>
      </div>
      <div class="ospf-apply-list" aria-live="polite" :aria-busy="pending">
        <div v-for="node in nodes" :key="node.nodeId" class="ospf-apply-row" :class="`status-${node.status}`">
          <span class="ospf-apply-node"><i aria-hidden="true" /><strong>{{ node.name }}</strong><small>{{ node.nodeId }}<template v-if="node.added || node.removed"> · +{{ node.added }} / −{{ node.removed }} 行</template></small></span>
          <span class="ospf-apply-status">{{ statusLabel[node.status] }}<small v-if="node.detail"> · {{ node.detail }}</small></span>
          <small v-for="(detail, i) in changes[node.nodeId]" :key="i" class="link-intent">{{ detail }}</small>
          <details v-if="node.diff" class="apply-node-diff">
            <summary>查看 {{ node.name }} 配置差异</summary>
            <ConfigDiff :diff="node.diff" :config="configs[node.nodeId] ?? ''" />
          </details>
        </div>
      </div>
      <p v-if="error" class="field-error" role="alert">{{ error }}</p>
    </div>
    <div class="dialog-actions form-footer">
      <button v-if="!completed" class="secondary-button" type="button" :disabled="pending" @click="close">取消</button>
      <button v-if="conflict" class="primary-button" type="button" :disabled="pending" @click="closeDialog(dialog, () => emit('compare'))">前往核对最新配置</button>
      <button v-else-if="completed" class="primary-button" type="button" @click="close">完成</button>
      <button v-else-if="error" class="secondary-button" type="button" :disabled="pending" @click="closeDialog(dialog, () => emit('retry'))">重新预检并重试</button>
      <button v-else class="primary-button" type="button" :disabled="pending" @click="emit('confirm')">{{ pending ? "正在处理…" : nodes.length ? "确认应用" : "仅保存域信息" }}</button>
    </div>
  </dialog>
</template>

<style scoped>
.ospf-apply-list .ospf-apply-row:has(.apply-node-diff) { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, auto); align-items: center; }
.apply-node-diff { grid-column: 1 / -1; min-width: 0; font-size: 12px; color: var(--accent); overflow-wrap: anywhere; }
.apply-node-diff summary { cursor: pointer; padding-block: 6px; }
.link-intent { grid-column: 1 / -1; color: var(--ink-soft); overflow-wrap: anywhere; }
.apply-node-diff pre { max-height: 32dvh; padding: 12px; background: var(--code-bg, #101820); color: var(--code-fg, #d6e4ef); border-radius: 6px; overflow: auto; white-space: pre; }
</style>
