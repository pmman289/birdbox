<script setup lang="ts">
import { locationText } from "./resource-inspection";
import ConfigDiff from "../shared/ConfigDiff.vue";
import { computed, nextTick, useTemplateRef } from "vue";
import type { PolicyResource, PolicyResourceEditorContext } from "@birdbox/contracts/api";

import { splitBirdPrefixEntries } from "@birdbox/contracts/prefix-entries";
import { policyBody, type Draft } from "./policy-draft";
import type { usePolicyReview } from "./use-policy-review";

type Reference = PolicyResourceEditorContext["references"][number];
const props = defineProps<{
  review: ReturnType<typeof usePolicyReview>;
  draft: Draft;
  pending: boolean;
  kindLabel: string;
  references: Reference[];
  affectedNodeIds: string[];
  nodeNames: ReadonlyMap<string, string>;
}>();
const emit = defineEmits<{ reference: [item: Reference]; adopt: []; recheck: [] }>();
const {
  editorError, comparison, initialResource, collection, inventoryRevision, editingId,
  contextReady, contextPending, previewPending, conflict, preview: definePreview, loadContext, keepDraft,
  prefixComparison, remoteRemovals, removalReviewed,
} = props.review;
const comparisonHeading = useTemplateRef<HTMLHeadingElement>("comparisonHeading");
async function compareLatest() {
  await loadContext(conflict.value);
  await nextTick();
  const heading = comparisonHeading.value;
  if (!heading || !comparison.value) return;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: "start", behavior: "instant" });
}
function rebase(merge = false) {
  keepDraft(merge);
  if (props.review.ready()) emit("recheck");
}
const editing = computed(() => editingId.value !== null);

const titles: Record<string, string> = {
  defines: "Define", functions: "Function", filters: "Filter", sessions: "BGP",
  statics: "Static", sourcePolicies: "源地址出口", ospf: "OSPF", kernels: "Kernel", pipes: "Pipe",
};
const localSummary = computed(() => {
  const body = policyBody(collection.value, props.draft, inventoryRevision.value);
  if (collection.value !== "defines" || props.draft.type === "expression") return JSON.stringify(body, null, 2);
  const entries = splitBirdPrefixEntries(props.draft.source);
  return JSON.stringify({ ...body, entries: entries.slice(0, 30), totalEntries: entries.length }, null, 2);
});
const prefixChanges = computed(() => {
  const changes = definePreview.value?.changes;
  if (!changes) return "";
  const removed = changes.removed.slice(0, 200).map(entry => "- " + entry);
  const added = changes.added.slice(0, 200).map(entry => "+ " + entry);
  return [...removed, ...added].join("\n");
});

function snapshotSummary(resource: PolicyResource | null): string {
  if (!resource) return "尚未创建";
  if ("source" in resource || resource.type === "expression") return JSON.stringify(resource, null, 2);
  return JSON.stringify({ ...resource, entries: resource.entries.slice(0, 30), totalEntries: resource.entries.length }, null, 2);
}

function nodeList(ids: string[]) {
  return ids.map(id => props.nodeNames.get(id) ?? id).join("、");
}
</script>

<template>
  <div class="policy-review-panels">
    <details class="define-references protocol-disclosure">
      <summary>引用与影响 · {{ references.length }} 个资源 / {{ affectedNodeIds.length }} 个节点</summary>
      <p class="protocol-help">{{ nodeList(affectedNodeIds) || '尚未选择节点' }}</p>
      <ul v-if="references.length">
        <li v-for="item in references" :key="item.kind + ':' + item.id">
          <strong>{{ titles[item.kind] ?? item.kind }} · {{ item.label }}</strong>
          <button type="button" class="secondary-button" :aria-label="'查看配置 · ' + item.label"
            :disabled="pending || previewPending" @click="emit('reference', item)">查看配置</button>
          <small v-for="(part, index) in item.locations" :key="index">{{ locationText(part, nodeNames) }}</small>
          <span>{{ item.via.length ? '经 ' + item.via.join(' → ') : '直接引用' }}</span>
          <small>{{ item.nodeIds ? nodeList(item.nodeIds) : '所有节点' }}</small>
        </li>
      </ul>
      <p v-else class="protocol-help">尚未被其它资源引用。创建后可在协议和策略中使用此 {{ kindLabel }}。</p>
    </details>
    <p v-if="editorError" role="alert" tabindex="-1" class="protocol-notice protocol-error">{{ editorError }}</p>
    <div v-if="conflict || (!contextReady && !contextPending)" class="define-conflict-actions">
      <button type="button" class="secondary-button" :disabled="contextPending" @click="compareLatest">
        {{ contextPending ? '正在读取' : '加载最新版本并对比' }}
      </button>
    </div>
    <section v-if="comparison" class="define-comparison">
      <h3 ref="comparisonHeading" tabindex="-1">版本对比 · 本地草稿仍保留</h3>
      <section v-if="prefixComparison" class="prefix-comparison" aria-label="网段变更对比">
        <div v-for="group in [
          ['他人新增', prefixComparison.theirs],
          ['他人已移除', prefixComparison.removedByOthers],
          ['我新增', prefixComparison.mine],
          ['保留草稿将删除', prefixComparison.pendingRemoval],
        ] as const" :key="group[0]">
          <strong>{{ group[0] }} · {{ group[1].length }}</strong>
          <pre v-if="group[1].length">{{ group[1].join('\n') }}</pre>
        </div>
        <p v-if="!prefixComparison.compatible">地址族或来源已改变，原列表将被替换。请核对预检结果。</p>
      </section>
      <p v-if="editing && !comparison.resource" class="protocol-help">
        此 {{ kindLabel }} 已在服务端删除。可保留本地内容，作为新 {{ kindLabel }} 重新预检并确认应用。
      </p>
      <div>
        <details><summary>打开时的配置</summary><pre>{{ snapshotSummary(initialResource) }}</pre></details>
        <details :open="!prefixComparison">
          <summary>服务端最新配置</summary>
          <pre>{{ comparison.resource ? snapshotSummary(comparison.resource) : editing ? '此 ' + kindLabel + ' 已删除' : '尚未创建' }}</pre>
        </details>
        <details><summary>我的草稿</summary><pre>{{ localSummary }}</pre></details>
      </div>
      <div class="define-conflict-actions">
        <button v-if="prefixComparison?.merged" type="button" class="primary-button" @click="rebase(true)">合并不冲突的新增项</button>
        <button v-if="comparison.resource" type="button" class="secondary-button" @click="emit('adopt')">采用最新配置</button>
        <button type="button" class="secondary-button" @click="rebase()">
          {{ editing && !comparison.resource ? '保留草稿并作为新 ' + kindLabel + ' 预检' : '保留草稿并重新预检' }}
        </button>
      </div>
    </section>
    <section v-if="definePreview" id="definePreview" class="protocol-preview" aria-live="polite">
      <h3>{{ definePreview.valid ? '预检通过 · 请确认变更后应用' : '预检未通过 · 请修正后重试' }}</h3>
      <section v-if="remoteRemovals.length" class="protocol-notice protocol-error" role="alert">
        <strong>即将移除他人新增的 {{ remoteRemovals.length }} 条前缀</strong>
        <pre>{{ remoteRemovals.join('\n') }}</pre>
        <label><input v-model="removalReviewed" type="checkbox" :disabled="pending">我已逐项核对并同意删除上述前缀</label>
      </section>
      <p>
        影响 {{ definePreview.configs.length }} 个节点 · {{ definePreview.references.length }} 个引用资源
        <span v-if="'type' in definePreview.resource && definePreview.resource.type !== 'expression'">
          · 新增 {{ definePreview.changes.addedCount }} / 移除 {{ definePreview.changes.removedCount }} 条前缀
        </span>
      </p>
      <details v-if="definePreview.changes.addedCount || definePreview.changes.removedCount">
        <summary>前缀增删明细（各最多 200 条）</summary>
        <pre>{{ prefixChanges }}</pre>
      </details>
      <details v-for="item in definePreview.configs" :key="item.nodeId" :open="!item.validation.ok">
        <summary>{{ nodeNames.get(item.nodeId) ?? item.nodeId }} · {{ item.validation.ok ? '通过' : '失败' }}</summary>
        <pre v-if="!item.validation.ok" role="alert">{{ item.validation.stderr || item.validation.stdout }}</pre>
        <ConfigDiff :config="item.config" :diff="item.diff || '该节点配置未变化'" />
        <details><summary>完整候选配置（含资源片段）</summary><pre>{{ item.config }}</pre></details>
      </details>
    </section>
  </div>
</template>

<style scoped>
.define-conflict-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.define-comparison h3 { scroll-margin-top: 14px; }
.policy-review-panels > .protocol-notice { margin-top: 14px; }
.define-references { margin-top: 18px; }
.define-references ul { list-style: none; padding: 0; margin: 8px 0; max-height: 250px; overflow: auto; }
.define-references li { display: grid; gap: 4px; padding: 10px 0; border-bottom: 1px solid var(--line); font-size: 12px; }
.define-references li span, .define-references li small { color: var(--muted); }
.define-comparison { margin: 16px 0; }
.prefix-comparison { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; margin: 12px 0; }
.prefix-comparison > div { min-width: 0; font-size: 12px; }
.prefix-comparison > div:last-of-type { color: var(--red); }
.prefix-comparison pre { max-height: 150px; overflow: auto; margin: 5px 0 0; }
.define-comparison details { padding: 8px; border: 1px solid var(--line); margin-bottom: 8px; }
.policy-review-panels pre { max-width: 100%; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; line-height: 1.65; }
.policy-review-panels .protocol-preview { margin-top: 18px; }
.policy-review-panels .protocol-preview details { margin-top: 12px; }
.policy-review-panels .protocol-preview summary { cursor: pointer; line-height: 1.6; }
</style>
