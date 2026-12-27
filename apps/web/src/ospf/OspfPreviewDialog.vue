<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, ref } from "vue";
import type { NodeDiff } from "./preview-state";
import ConfigDiff from "../shared/ConfigDiff.vue";

const props = defineProps<{
  nodes: { id: string; name: string }[];
  configs: Record<string, string>;
  diffs: Record<string, NodeDiff>;
  validated: boolean;
  error: string;
  changes: Record<string, string[]>;
  unchanged: boolean;
}>();
const emit = defineEmits<{ apply: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const current = ref("");
const view = ref<"config" | "diff">("config");
const entries = computed(() => {
  const names = new Map(props.nodes.map(node => [node.id, node.name]));
  const ids = new Set([...Object.keys(props.diffs), ...Object.keys(props.configs)]);
  return [...ids].map(id => ({ id, name: names.get(id) ?? id, diff: props.diffs[id] }));
});
const selected = computed(() => entries.value.find(entry => entry.id === current.value) ?? entries.value[0]);
const updating = computed(() => entries.value.filter(entry => entry.diff?.checked && entry.diff?.changed).length);
const hasDiff = computed(() => !!selected.value?.diff?.unified);
const source = computed(() => {
  if (!selected.value) return "服务端未返回节点候选配置";
  return view.value === "diff" && hasDiff.value ? selected.value.diff?.unified
    : props.configs[selected.value.id] || selected.value.diff?.error || "没有可显示的候选配置";
});

function open(id: string): void {
  const failed = entries.value.find(entry => entry.diff?.valid === false);
  const affected = entries.value.filter(entry => entry.diff?.changed);
  const preferred = affected.find(entry => entry.id === id) ?? affected[0];
  current.value = failed?.id ?? preferred?.id ?? id;
  view.value = props.validated && !failed && preferred?.diff?.unified ? "diff" : "config";
  showDialog(dialog.value);
}
function close(afterClose?: () => void): void {
  closeDialog(dialog.value, afterClose);
}
defineExpose({ open, close });
</script>

<template>
  <dialog ref="dialog" class="route-dialog ospf-preview-dialog" aria-labelledby="ospfPreviewDialogTitle" @cancel.prevent="close()">
    <div class="route-dialog-shell">
      <header class="route-dialog-head">
        <div>
          <h2 id="ospfPreviewDialogTitle">OSPF 配置预览</h2>
          <span v-if="validated">已通过服务端预检 · 检查 {{ entries.length }} 台 · 更新 {{ updating }} 台</span>
          <span v-else>{{ error ? "预检未通过" : "服务端生成草稿" }} · {{ entries.length }} 个节点</span>
        </div>
        <button class="icon-button" type="button" title="关闭" aria-label="关闭 OSPF 配置预览" @click="close()">×</button>
      </header>
      <p v-if="error" role="alert" class="field-error">{{ error }}</p>
      <div class="preview-browser">
        <section v-if="entries.length" class="ospf-preview-diff-summary" aria-label="节点配置变更摘要">
          <h3>节点变更摘要</h3>
          <button v-for="node in entries" :key="node.id" type="button" class="ospf-preview-diff-row"
            :aria-pressed="node.id === selected?.id" @click="current = node.id">
            <strong>{{ node.name }}</strong>
            <span v-if="!node.diff">草稿</span>
            <span v-else-if="!node.diff.valid" class="field-error">预检失败：{{ node.diff.error }}</span>
            <span v-else-if="node.diff.changed">+{{ node.diff.added }} / −{{ node.diff.removed }} 行</span>
            <span v-else>无配置变化 · 不更新</span>
            <small v-for="(detail, i) in changes[node.id]" :key="i" class="link-intent">{{ detail }}</small>
          </button>
        </section>
        <section class="preview-source" aria-label="节点候选配置">
          <div class="preview-views">
            <strong aria-live="polite">{{ selected?.name ?? "配置预览" }}</strong>
            <div v-if="hasDiff" role="group" aria-label="预览内容">
              <button type="button" class="secondary-button" :aria-pressed="view === 'config'" @click="view = 'config'">候选配置</button>
              <button type="button" class="secondary-button" :aria-pressed="view === 'diff'" @click="view = 'diff'">配置差异</button>
            </div>
          </div>
          <ConfigDiff v-if="selected && view === 'diff' && hasDiff" :key="selected.id" :diff="source ?? ''"
            :config="configs[selected.id] ?? ''" class="ospf-preview-fullscreen" />
          <pre v-else :key="selected?.id" class="ospf-preview-fullscreen" tabindex="0">{{ source }}</pre>
        </section>
      </div>
      <div v-if="validated" class="dialog-actions ospf-preview-actions">
        <span class="field-hint">{{ unchanged ? "与已生效配置一致，无需保存或下发。" : updating ? "仅更新配置发生变化的节点。" : "仅保存域信息，无需重载 BIRD。" }}</span>
        <button v-if="!unchanged" class="primary-button" type="button" @click="emit('apply')">{{ updating ? '查看应用计划' : '查看保存内容' }}</button>
        <button v-else class="secondary-button" type="button" @click="close()">完成</button>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.route-dialog-shell { container: ospf-preview / inline-size; gap: 12px; overflow-y: auto; }
.preview-browser { display: grid; grid-template-columns: minmax(200px, 27%) minmax(0, 1fr); gap: 16px; flex: 1; min-height: 180px; }
.ospf-preview-diff-summary { align-content: start; overflow-y: auto; margin: 0; padding: 8px; }
.ospf-preview-diff-summary h3 { padding: 6px 8px; }
.ospf-preview-diff-row { width: 100%; text-align: left; border-radius: 6px; border: 1px solid transparent; padding: 10px; background: transparent; color: var(--ink); overflow-wrap: anywhere; }
.ospf-preview-diff-row:hover { border-color: var(--line-strong); }
.link-intent { grid-column: 1 / -1; font-size: 12px; line-height: 1.55; color: var(--ink-soft); }
.ospf-preview-diff-row[aria-pressed="true"], .preview-views button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-border); }
.preview-source { display: flex; flex-direction: column; min-width: 0; min-height: 0; grid-column: -2 / -1; }
.preview-views, .preview-views > div { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
.preview-views strong { font-size: 14px; overflow-wrap: anywhere; }
.preview-views button { font-size: 12px; min-height: 34px; padding: 6px 10px; }
.ospf-preview-fullscreen { margin-top: 8px; }
@container ospf-preview (max-width: 670px) {
  .preview-browser { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(155px, 1fr); gap: 10px; min-height: 300px; }
  .ospf-preview-diff-summary { max-height: min(180px, 24dvh); }
  .ospf-preview-diff-row { padding: 7px; }
  .ospf-preview-fullscreen { padding: 10px; }
  .ospf-preview-actions { flex-wrap: wrap; gap: 8px; }
}
</style>
