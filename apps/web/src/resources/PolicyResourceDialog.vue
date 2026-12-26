<script setup lang="ts">
import FormHeader from "../shared/FormHeader.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";

import type { PolicyResource, PolicyResourceEditorContext } from "@birdbox/contracts/api";
import type { PolicyCollection } from "@birdbox/contracts/inventory";

import PolicyReferencePicker from "./PolicyReferencePicker.vue";
import PolicyReviewPanels from "./PolicyReviewPanels.vue";
import { describeSavedScope } from "./editor-recovery";
import { usePolicyReview } from "./use-policy-review";
import { usePolicyChanges } from "./use-policy-changes";
import { useIrrPreview } from "./use-irr-preview";
import { defaultSource, draftFromResource, sourceDraftKey, type Draft, type DefineType } from "./policy-draft";
import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import MultiNodeScopeField from "../shared/MultiNodeScopeField.vue";
import { policyResourceReferences } from "@birdbox/contracts/define-references";
import { splitBirdPrefixEntries } from "@birdbox/contracts/prefix-entries";
import { deploymentSummary } from "../shared/deployment";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";
import {
  policySourceReferenceInsertion,
  type PolicyReferenceResource,
} from "../shared/policy-references";
import { uniqueBirdName } from "../shared/resource-names";

const dialog = ref<HTMLDialogElement | null>(null);
const form = ref<HTMLFormElement | null>(null);
const editor = ref<HTMLTextAreaElement | null>(null);
const pickerKey = ref(0);
const line = ref(1);
const column = ref(1);
const nameEdited = ref(false);
const sourceEdited = ref(false);
const scopeError = ref(false);
const { dashboard } = useDashboardStore();
const draft = reactive(draftFromResource(null));
const prefixSearch = ref("");
const sourceDrafts = new Map<string, Pick<Draft, "source" | "sync">>();
const irr = useIrrPreview(draft);
const { entries: expandedSnapshot, pending: resolving } = irr;
const review = usePolicyReview({ draft, onError: showFieldError });
const {
  collection, editingId, initialResource, contextReferences, editorError, conflict, reconciliationId, comparison,
  contextReady, contextPending, previewPending, preview: definePreview, dirty, signature: draftSignature,
} = review;
const { pending, submit } = usePolicyChanges({
  review,
  onError: showFieldError,
  async onSuccess(method, result, resource) {
    const signal = review.signal();
    const selected = resource.nodeIds?.[0] ?? dashboard.value?.node?.id ?? null;
    await loadDashboard(selected, dashboard.value?.selectedPeer?.id ?? null).catch(() => {
      if (!signal?.aborted) dispatchToast("操作已成功，请刷新资源列表", "error");
    });
    if (signal?.aborted) return;
    window.dispatchEvent(new CustomEvent("birdbox:resource-tab-select", { detail: { target: collection.value } }));
    dismiss();
    const message = method === "DELETE" ? "已删除"
      : (method === "PUT" ? "已更新，" : "已添加，") + deploymentSummary(result.deployment);
    dispatchToast(kindLabel.value + " " + message, "success");
  },
});

const references = computed(() => {
  if (definePreview.value) return definePreview.value.references;
  if (contextReferences.value) return contextReferences.value;
  const inventory = dashboard.value?.inventory;
  return inventory && initialResource.value ? policyResourceReferences(inventory, initialResource.value, collection.value) : [];
});
const affectedNodeIds = computed(() => {
  const all = nodes.value.map(node => node.id);
  const previous = initialResource.value ? initialResource.value.nodeIds ?? all : [];
  return [...new Set([...previous, ...(draft.nodeIds ?? all)])];
});
const prefixEntries = computed(() => expandedSnapshot.value ?? splitBirdPrefixEntries(draft.source));
const duplicatePrefixCount = computed(() => prefixEntries.value.length - new Set(prefixEntries.value.map(entry => entry.replace(/\s+/g, ""))).size);
const matchingPrefixes = computed(() => prefixEntries.value.filter(entry => entry.toLowerCase().includes(prefixSearch.value.toLowerCase())));
async function revealFeedback(): Promise<void> {
  await nextTick();
  const content = dialog.value?.querySelector<HTMLElement>(".policy-editor-content");
  const feedback = dialog.value?.querySelector<HTMLElement>(".policy-review-panels > [role='alert']");
  if (!content || !feedback) return;
  content.scrollTop += feedback.getBoundingClientRect().top - content.getBoundingClientRect().top - 8;
  feedback.focus({ preventScroll: true });
}
function adoptRemote() {
  if (!comparison.value) return;
  const resource = comparison.value.resource;
  if (!resource) return;
  open(collection.value, resource);
}
function openReference(item: PolicyResourceEditorContext["references"][number]) {
  if (item.kind === "sessions" || item.kind === "ospf") return;
  close(); if (dialog.value?.open) return;
  window.dispatchEvent(new CustomEvent("birdbox:resource-tab-select", { detail: { target: item.kind } }));
  window.dispatchEvent(new CustomEvent("birdbox:resource-edit", { detail: { kind: item.kind, id: item.id } }));
}
async function inspectDefine(refreshSnapshot = false): Promise<void> {
  if (!contextReady.value || conflict.value || !form.value) return;
  scopeError.value = draft.nodeIds !== null && draft.nodeIds.length === 0;
  if (scopeError.value || !affectedNodeIds.value.length) {
    editorError.value = nodes.value.length ? "请至少选择一个下发节点" : `请先添加受管节点，再预检 ${kindLabel.value} 配置`;
    return;
  }
  if (!validateForm(form.value)) return;
  const result = await review.inspect(refreshSnapshot);
  if (!result) return;
  await nextTick();
  if (definePreview.value !== result) return;
  const content = dialog.value?.querySelector<HTMLElement>(".policy-editor-content");
  const panel = dialog.value?.querySelector<HTMLElement>("#definePreview");
  if (content && panel) content.scrollTop += panel.getBoundingClientRect().top - content.getBoundingClientRect().top;
}

function deduplicatePrefixes() { draft.source = [...new Set(prefixEntries.value.map(entry => entry.replace(/\s+/g, "")))].join("\n"); sourceEdited.value = true; }
async function importPrefixes(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0];
  if (!file) return;
  if (file.size > 1024 * 1024) { editorError.value = "导入文件不能超过 1 MiB"; input.value = ""; return; }
  const signal = review.signal();
  const signature = draftSignature.value;
  const current = () => signal && !signal.aborted && !pending.value && signature === draftSignature.value;
  try {
    const text = await file.text();
    if (!current()) return;
    // Split each list separately because BIRD lists may have their own brackets.
    draft.source = [...prefixEntries.value, ...splitBirdPrefixEntries(text)].join("\n");
    sourceEdited.value = true;
  } catch {
    if (current()) editorError.value = "读取文件失败，请重试";
  } finally {
    input.value = "";
  }
}
function exportPrefixes() {
  const url = URL.createObjectURL(new Blob([prefixEntries.value.join("\n")], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a"); link.href = url; link.download = `${draft.name || "prefixes"}.txt`; link.click(); URL.revokeObjectURL(url);
}
function applyTemplate(event: Event) {
  const select = event.target as HTMLSelectElement;
  if (draft.source.trim() && !window.confirm("用模板替换当前表达式？")) { select.value = ""; return; }
  draft.source = select.value; sourceEdited.value = true; select.value = "";
}

const editing = computed(() => editingId.value !== null);
const kindLabel = computed(() => collection.value === "functions" ? "Function" : collection.value === "filters" ? "Filter" : "Define");
const icon = computed(() => collection.value === "functions" ? "policy" : collection.value === "filters" ? "filter" : "layers");
const isCidrDefine = computed(() => collection.value === "defines" && draft.type !== "expression");
const isIrrDefine = computed(() => isCidrDefine.value && draft.entrySourceKind === "irr-as-set");
const sourceLabel = computed(() => collection.value !== "defines" ? "源码" : draft.type === "cidr4" ? "IPv4 CIDR 条目" : draft.type === "cidr6" ? "IPv6 CIDR 条目" : "值 / 表达式");
const sourcePlaceholder = computed(() => collection.value === "functions"
  ? "function allow_route()\n{\n  return true;\n}"
  : collection.value === "filters"
    ? "filter peer_policy\n{\n  reject;\n}"
    : draft.type === "cidr4"
      ? "10.0.0.0/8+\n192.0.2.0/24"
      : draft.type === "cidr6"
        ? "2001:db8::/32+\n2001:db8:100::/48"
        : "150");
const lineNumbers = computed(() => Array.from({ length: Math.max(1, draft.source.split("\n").length) }, (_, index) => index + 1).join("\n"));
const nodes = computed(() => review.scopeNodes.value ?? dashboard.value?.inventory.nodes ?? []);
const nodeNames = computed(() => new Map(nodes.value.map((node) => [node.id, node.name])));

const fieldMappings = [
  [/可用范围|不存在的节点|作用域不兼容/, "policyResourceNodeScope"],
  [/Define 类型/, "policyResourceType"],
  [/显示名称/, "policyResourceLabel"],
  [/BIRD 全局标识符冲突|BIRD .*名称|Define 名称|策略名称|声明开始/, "policyResourceName"],
  [/CIDR 条目|前缀模式|前缀长度|CIDR 列表|Define 表达式|策略源码|源码|顶层声明|花括号|括号|依赖形成循环|声明顺序/, "policyResourceSource"],
  [/AS-SET/, "policyResourceAsSet"],
  [/IRR Server/, "policyResourceIrrServer"],
  [/Database/, "policyResourceIrrDatabases"],
  [/前缀上限/, "policyResourcePrefixLimit"],
] as const;

function showFieldError(reason: unknown) {
  if (form.value) presentFormError(form.value, reason, fieldMappings);
}

function defaultName(): string {
  const inventory = dashboard.value?.inventory;
  if (!inventory) return "";
  const prefix = collection.value === "functions" ? "function"
    : collection.value === "filters" ? "filter"
      : draft.type === "cidr4" ? "prefix4" : draft.type === "cidr6" ? "prefix6" : "define";
  return uniqueBirdName(inventory, prefix, draft.label, editing.value ? [draft.name] : []);
}

function syncName(): void {
  if (editing.value || nameEdited.value || !draft.label) return;
  const previous = draft.name;
  const generated = defaultName();
  draft.name = generated;
  if (!sourceEdited.value) {
    draft.source = isCidrDefine.value ? "" : defaultSource(collection.value, generated);
  } else if (previous && collection.value !== "defines") {
    const declaration = collection.value === "functions" ? "function" : "filter";
    const escaped = previous.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    draft.source = draft.source.replace(new RegExp(`^(\\s*${declaration}\\s+)${escaped}(?=\\s*[({])`), `$1${generated}`);
  }
}

function switchSource(update: () => void): void {
  sourceDrafts.set(sourceDraftKey(draft), { source: draft.source, sync: draft.sync });
  update();
  const remembered = sourceDrafts.get(sourceDraftKey(draft));
  draft.source = remembered?.source ?? (draft.type === "expression" ? "true" : "");
  draft.sync = remembered?.sync ?? null;
  sourceEdited.value = Boolean(draft.source);
  prefixSearch.value = "";
  if (form.value) clearFormValidation(form.value);
}
function changeType(event: Event): void {
  switchSource(() => { draft.type = (event.target as HTMLSelectElement).value as DefineType; });
  if (!editing.value && !nameEdited.value) draft.name = defaultName();
}
function changeEntrySource(event: Event): void {
  switchSource(() => { draft.entrySourceKind = (event.target as HTMLSelectElement).value as Draft["entrySourceKind"]; });
}

function open(nextCollection: PolicyCollection, resource: PolicyResource | null): void {
  if (pending.value) return;
  const signal = review.begin(nextCollection, resource);
  irr.reset();
  sourceDrafts.clear();
  pickerKey.value++;
  line.value = column.value = 1;
  prefixSearch.value = "";
  nameEdited.value = Boolean(resource);
  sourceEdited.value = Boolean(resource);
  scopeError.value = false;
  if (!resource) syncName();
  if (form.value) clearFormValidation(form.value);
  if (!dialog.value?.open) dialog.value?.showModal();
  void nextTick(() => {
    if (signal.aborted) return;
    if (collection.value === "defines") {
      const content = dialog.value?.querySelector<HTMLElement>(".policy-editor-content");
      if (content) content.scrollTop = 0;
    }
    document.querySelector<HTMLInputElement>("#policyResourceLabel")?.focus({ preventScroll: collection.value === "defines" });
  });
  void review.loadContext();
}

function close(): void {
  if (pending.value) return;
  if (dirty.value && !window.confirm(`放弃尚未保存的 ${kindLabel.value} 修改？`)) return;
  dismiss();
}

function dismiss() {
  review.end();
  irr.reset();
  dialog.value?.close();
}

function updateCursor(): void {
  const textarea = editor.value;
  if (!textarea) return;
  const before = textarea.value.slice(0, textarea.selectionStart);
  const lines = before.split("\n");
  line.value = lines.length;
  column.value = (lines.at(-1)?.length ?? 0) + 1;
}

function replaceSource(start: number, end: number, text: string, selectionStart: number, selectionEnd = selectionStart): void {
  const textarea = editor.value;
  if (!textarea) return;
  textarea.setRangeText(text, start, end, "end");
  textarea.setSelectionRange(selectionStart, selectionEnd);
  draft.source = textarea.value;
  sourceEdited.value = true;
  updateCursor();
}

function handleEditorKeydown(event: KeyboardEvent): void {
  const textarea = editor.value;
  if (!textarea || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Tab") {
    // Preserve a keyboard route out of the editor without losing block unindent.
    if (event.shiftKey && textarea.selectionStart === textarea.selectionEnd) return;
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end, value: source } = textarea;
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    if (start === end && !event.shiftKey) {
      replaceSource(start, end, "  ", start + 2);
      return;
    }
    const blockEnd = source.indexOf("\n", end);
    const replaceEnd = blockEnd < 0 ? source.length : blockEnd;
    const block = source.slice(lineStart, replaceEnd);
    const lines = block.split("\n");
    const transformed = lines.map((value) => event.shiftKey ? value.replace(/^ {1,2}/, "") : `  ${value}`);
    const firstDelta = (transformed[0]?.length ?? 0) - (lines[0]?.length ?? 0);
    const replacement = transformed.join("\n");
    replaceSource(lineStart, replaceEnd, replacement, Math.max(lineStart, start + firstDelta), Math.max(lineStart, end + replacement.length - block.length));
    return;
  }
  if (event.key !== "Enter") return;
  event.preventDefault();
  const { selectionStart: start, selectionEnd: end, value: source } = textarea;
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  const currentLine = source.slice(lineStart, start);
  const baseIndent = currentLine.match(/^\s*/)?.[0] ?? "";
  const nested = currentLine.trimEnd().endsWith("{");
  const indent = nested ? `${baseIndent}  ` : baseIndent;
  if (nested && source.slice(end).trimStart().startsWith("}")) {
    const insertion = `\n${indent}\n${baseIndent}`;
    replaceSource(start, end, insertion, start + 1 + indent.length);
  } else {
    const insertion = `\n${indent}`;
    replaceSource(start, end, insertion, start + insertion.length);
  }
}

function insertReference(resource: PolicyReferenceResource, kind: "define" | "function"): void {
  const textarea = editor.value;
  if (!textarea) return;
  const insertion = policySourceReferenceInsertion(resource, kind);
  replaceSource(textarea.selectionStart, textarea.selectionEnd, insertion, textarea.selectionStart + insertion.length);
  textarea.focus();
}

async function save(): Promise<void> {
  if (pending.value || previewPending.value || !review.ready()) return;
  const candidate = definePreview.value;
  if (!candidate?.valid) return inspectDefine();
  if (!form.value || !validateForm(form.value)) return;
  if (!window.confirm(`确认将此 ${kindLabel.value} 变更应用到 ${candidate.configs.length} 个节点？`)) return;
  await submit("apply");
}

async function resolvePreview(): Promise<void> {
  if (!form.value || !validateForm(form.value) || pending.value) return;
  try {
    const count = await irr.expand();
    if (count !== undefined) dispatchToast(`测试展开成功，共 ${count} 条前缀`, "success");
  } catch (cause) {
    showFieldError(cause);
  }
}

async function syncNow(): Promise<void> {
  if (!editingId.value || dirty.value || conflict.value) return;
  await inspectDefine(true);
}

async function remove(): Promise<void> {
  const resource = initialResource.value;
  if (!resource || !review.ready() || pending.value || previewPending.value) return;
  if (contextReferences.value?.length) {
    editorError.value = `此 ${kindLabel.value} 仍被引用，请先在下方引用与影响中查看并解除引用后再删除。`;
    dialog.value?.querySelector<HTMLDetailsElement>(".define-references")?.setAttribute("open", "");
    return;
  }
  const impact = `将影响已保存范围的 ${describeSavedScope(nodes.value, resource.nodeIds)}。未保存修改会被放弃。`;
  if (!window.confirm(`删除 ${kindLabel.value} ${resource.name}？${impact}`)) return;
  await submit("remove");
}

function beforeUnload(event: BeforeUnloadEvent) {
  if (dialog.value?.open && (dirty.value || pending.value)) { event.preventDefault(); event.returnValue = ""; }
}
function canSwitch(): boolean {
  return !pending.value && !(dialog.value?.open && dirty.value && !window.confirm(`放弃尚未保存的 ${kindLabel.value} 修改并切换资源？`));
}
function handleCreate(event: CustomEvent<{ kind: string }>): void {
  if (!["defines", "functions", "filters"].includes(event.detail.kind) || !canSwitch()) return;
  if (event.detail.kind === "defines" || event.detail.kind === "functions" || event.detail.kind === "filters") open(event.detail.kind, null);
}

function handleEdit(event: CustomEvent<{ kind: string; id: string }>): void {
  const kind = event.detail.kind;
  if (!["defines", "functions", "filters"].includes(kind) || !canSwitch()) return;
  if (kind !== "defines" && kind !== "functions" && kind !== "filters") return;
  const resource = dashboard.value?.inventory[kind].find((item) => item.id === event.detail.id) ?? null;
  if (resource) open(kind, resource);
}

onMounted(() => {
  window.addEventListener("beforeunload", beforeUnload);
  window.addEventListener("birdbox:resource-create", handleCreate);
  window.addEventListener("birdbox:resource-edit", handleEdit);
});
onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", beforeUnload);
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="policyResourceDialog" ref="dialog" class="editor-dialog form-dialog policy-editor-dialog define-editor-dialog" aria-labelledby="policyResourceDialogTitle" @cancel.prevent="close">
    <form id="policyResourceForm" ref="form" novalidate :aria-busy="pending" @submit.prevent="save">
      <FormHeader title-id="policyResourceDialogTitle" :icon="icon" :title="(editing ? '编辑 ' : '添加 ') + kindLabel" :busy="pending" @close="close">
        <span class="define-heading-status">{{ !editing ? '新建草稿' : dirty ? '未保存修改' : '已保存配置' }} · 影响 {{ affectedNodeIds.length }} 个节点 · {{ references.length }} 个引用资源</span>
      </FormHeader>
      <div class="form-body policy-editor-content">
        <fieldset class="dialog-grid policy-editor-fields" :disabled="pending">
          <div id="policyResourceLabelField" class="field"><label for="policyResourceLabel">显示名称 / 备注</label><input id="policyResourceLabel" v-model.trim="draft.label" maxlength="80" required :placeholder="collection === 'defines' ? '例如 客户网段' : '例如 上游导入优先级'" @input="syncName"></div>
          <div class="field"><label for="policyResourceName">BIRD 名称（自动，可编辑）</label><input id="policyResourceName" v-model.trim="draft.name" pattern="[A-Za-z_][A-Za-z0-9_]*" required @input="nameEdited = true"></div>
          <MultiNodeScopeField id="policyResourceNodeScope" v-model="draft.nodeIds" :nodes="nodes" :invalid="scopeError" @change="scopeError = false" />
          <div v-if="collection === 'defines'" class="define-source-selectors full-width">
            <div id="policyResourceTypeField" class="field" :class="{ 'full-width': !isCidrDefine }"><label for="policyResourceType">Define 类型</label><select id="policyResourceType" :value="draft.type" @change="changeType"><option value="cidr4">IPv4 CIDR 列表</option><option value="cidr6">IPv6 CIDR 列表</option><option value="expression">表达式</option></select></div>
            <div v-if="isCidrDefine" class="field"><label for="policyResourceEntrySource">条目来源</label><select id="policyResourceEntrySource" :value="draft.entrySourceKind" @change="changeEntrySource"><option value="manual">手工填写</option><option value="irr-as-set">AS-SET 自动展开</option></select></div>
          </div>
          <p v-if="collection === 'defines'" class="protocol-help full-width define-type-hint">
            {{ draft.type === 'expression' ? '表达式可填写整数、布尔值和集合等 BIRD 常量。' : '带 +、- 或长度范围的条目可用于匹配，无法直接生成 Static 路由。' }}切换类型会保留已有输入。
          </p>
          <template v-if="isIrrDefine">
            <div class="field"><label for="policyResourceAsSet">AS-SET</label><input id="policyResourceAsSet" v-model.trim="draft.asSet" required placeholder="AS219332:AS-PMMAN"></div>
            <div class="field"><label for="policyResourceIrrServer">IRR Server</label><input id="policyResourceIrrServer" v-model.trim="draft.server" required placeholder="rr.ntt.net"></div>
            <div class="field full-width"><label for="policyResourceIrrDatabases">IRR Databases（逗号分隔，留空使用服务器默认）</label><input id="policyResourceIrrDatabases" v-model.trim="draft.databases" placeholder="RIPE,ARIN,APNIC"></div>
            <div class="field"><label for="policyResourceRefreshInterval">刷新间隔（秒）</label><input id="policyResourceRefreshInterval" v-model.number="draft.refreshIntervalSeconds" type="number" min="900" max="2592000" required></div>
            <div class="field"><label for="policyResourcePrefixLimit">前缀上限</label><input id="policyResourcePrefixLimit" v-model.number="draft.prefixLimit" type="number" min="1" max="100000" required></div>
            <label class="toggle-row full-width" for="policyResourceMoreSpecific"><span><strong>允许匹配更具体前缀</strong></span><input id="policyResourceMoreSpecific" v-model="draft.allowMoreSpecific" type="checkbox"><i aria-hidden="true"></i></label>
            <p class="protocol-help full-width">测试展开仅查看当前输入的结果。立即同步使用已保存来源，先预检增删，再确认应用。普通保存会复用已保存快照。</p>
            <div class="irr-actions full-width">
              <button class="secondary-button" type="button" :disabled="pending || resolving" @click="resolvePreview">
                {{ resolving ? "正在展开" : "测试展开" }}
              </button>
              <button v-if="editing" class="secondary-button" type="button"
                :disabled="pending || resolving || previewPending || dirty || conflict || !contextReady"
                :title="dirty ? '请先预检并应用当前修改，再同步已保存配置' : '同步已保存的来源'" @click="syncNow">
                立即同步并应用
              </button>
              <span>{{ prefixEntries.length ? prefixEntries.length + ' 条前缀' : '尚无快照' }}</span>
            </div>
            <div v-if="draft.sync" class="irr-sync-status full-width" :class="draft.sync.status">
              <strong>{{ draft.sync.status === 'error' ? '最近同步失败，节点继续使用旧快照' : '动态快照状态' }}</strong>
              <span v-if="draft.sync.lastSuccessAt">最近成功时间 {{ new Date(draft.sync.lastSuccessAt).toLocaleString() }}</span>
              <span v-if="draft.sync.nextRefreshAt">下次刷新时间 {{ new Date(draft.sync.nextRefreshAt).toLocaleString() }}</span>
              <span v-if="draft.sync.error">{{ draft.sync.error }}</span>
            </div>
          </template>
          <div id="policyResourceSourceField" class="field full-width">
            <div v-if="isCidrDefine" class="define-prefix-toolbar">
              <span>{{ prefixEntries.length }} 条 · {{ duplicatePrefixCount }} 条重复{{ !isIrrDefine ? ' · 手工最多 256 条' : '' }}</span>
              <div>
                <label v-if="!isIrrDefine" class="secondary-button define-import">
                  导入文本
                  <input type="file" accept=".txt,.csv,text/plain,text/csv" aria-label="导入前缀文本" @change="importPrefixes">
                </label>
                <button v-if="!isIrrDefine" type="button" class="secondary-button" @click="deduplicatePrefixes">去重并整理</button>
                <button type="button" class="secondary-button" :disabled="!prefixEntries.length" @click="exportPrefixes">导出前缀</button>
              </div>
            </div>
            <label v-if="collection === 'defines' && draft.type === 'expression'" class="define-template">
              从模板开始
              <select aria-label="表达式模板" @change="applyTemplate">
                <option value="">选择模板（可选）</option>
                <option value="150">整数 / Local Preference</option>
                <option value="true">布尔值</option>
                <option value="[64512, 64513]">ASN 集合</option>
                <option value="[(64512, 100), (64512, 200)]">Community 集合</option>
              </select>
            </label>
            <label id="policyResourceSourceLabel" for="policyResourceSource">{{ sourceLabel }}</label>
            <p v-if="isCidrDefine && !isIrrDefine" class="protocol-help">每行一个前缀，也支持逗号分隔。示例：/24 精确匹配、/24+ 含更具体前缀、/24{24,28} 限制长度。</p>
            <div v-if="!isIrrDefine" class="code-input">
              <pre id="policySourceLines" class="code-input-lines" aria-hidden="true">{{ lineNumbers }}</pre>
              <textarea id="policyResourceSource" ref="editor" v-model="draft.source" class="policy-source-editor"
                spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" required :placeholder="sourcePlaceholder"
                aria-describedby="policySourceKeyboardHint" @input="sourceEdited = true; updateCursor()"
                @keydown="handleEditorKeydown" @click="updateCursor" @keyup="updateCursor"></textarea>
              <span id="policySourceKeyboardHint" hidden>Tab 缩进。选中代码后 Shift 加 Tab 减少缩进，未选中时移出编辑框。</span>
              <div class="code-input-status"><span>BIRD</span><span id="policySourcePosition">Ln {{ line }}, Col {{ column }}</span></div>
            </div>
            <div v-if="isIrrDefine" class="define-snapshot">
              <strong>{{ expandedSnapshot ? '测试展开结果 · 尚未应用，以服务端预检为准' : prefixEntries.length ? '已保存前缀快照' : '尚未生成快照' }}</strong>
              <input v-model="prefixSearch" type="search" placeholder="搜索快照前缀" aria-label="搜索快照前缀">
              <p class="protocol-help">匹配 {{ matchingPrefixes.length }} 条，最多展示前 200 条。完整快照可导出。</p>
              <pre tabindex="0">{{ matchingPrefixes.slice(0, 200).join('\n') || (prefixEntries.length ? '没有匹配的前缀，请调整搜索条件' : '尚无快照，点击测试展开查看当前来源') }}</pre>
            </div>
            <PolicyReferencePicker v-if="!isCidrDefine" :key="pickerKey" :inventory="dashboard?.inventory"
              :collection="collection" :editing-id="editingId" :node-ids="draft.nodeIds" :node-names="nodeNames"
              @insert="insertReference" />
          </div>
          <label class="toggle-row full-width" for="policyResourceEnabled"><span><strong>启用资源</strong></span><input id="policyResourceEnabled" v-model="draft.enabled" type="checkbox"><i aria-hidden="true"></i></label>
        </fieldset>
        <PolicyReviewPanels :review="review" :draft="draft" :pending="pending" :kind-label="kindLabel"
          :references="references" :affected-node-ids="affectedNodeIds" :node-names="nodeNames"
          @reference="openReference" @adopt="adoptRemote" />
      </div>
      <div class="dialog-actions form-footer define-actions">
        <button v-if="editing" id="deletePolicyResourceButton" class="text-danger-button" type="button"
          :disabled="pending || previewPending || !contextReady || conflict" @click="remove">删除资源</button>
        <button v-if="editorError && !pending && !previewPending && !contextPending" type="button"
          class="protocol-save-hint define-feedback-link" @click="revealFeedback">
          {{ reconciliationId ? '应用结果待确认 · 核对已保存配置' : conflict ? '版本冲突 · 查看处理方式' : '操作未完成 · 查看错误详情' }}
        </button>
        <span v-else class="protocol-save-hint" role="status">
          {{ pending ? '正在预检并应用，请稍候' : previewPending ? '正在预检，可继续修改或取消' : contextPending ? '正在读取版本'
            : definePreview?.valid ? '当前草稿预检通过' : '先预检查看变更，再确认应用' }}
        </span>
        <button class="secondary-button" type="button" data-close="policyResourceDialog" :disabled="pending" @click="close">取消</button>
        <button v-if="definePreview?.valid" type="button" class="secondary-button"
          :disabled="pending || previewPending || !contextReady || conflict" @click="inspectDefine()">重新预检</button>
        <button id="savePolicyResourceButton" class="primary-button" type="submit"
          :disabled="pending || previewPending || !contextReady || conflict">
          {{ pending ? '正在应用…' : previewPending ? '预检中…' : definePreview?.valid ? '确认应用' : '预检并查看变更' }}
        </button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.define-source-selectors { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 156px), 1fr)); gap: 12px 18px; }
.define-type-hint { margin: -7px 0 0; }
.policy-editor-fields { border: 0; padding: 0; margin: 0; min-width: 0; }
.define-actions .define-feedback-link { border: 0; background: transparent; padding: 0; color: var(--red); text-align: left; text-decoration: underline; cursor: pointer; line-height: 1.6; }
.define-prefix-toolbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 12px; font-size: 11px; color: var(--muted); }
.define-prefix-toolbar > div { display: flex; flex-wrap: wrap; gap: 8px; }
.define-prefix-toolbar .secondary-button { font-size: 11px; min-height: 32px; padding: 6px 9px; }
.define-prefix-toolbar .define-import { position: relative; display: inline-flex; align-items: center; cursor: pointer; overflow: hidden; margin: 0; border-radius: var(--control-radius); }
.define-import:focus-within { box-shadow: var(--focus-ring); }
#policyResourceSourceField .protocol-help { margin-bottom: 8px; }
.define-import input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.define-template { display: grid; gap: 8px; margin-bottom: 14px; }
.define-snapshot { display: grid; gap: 10px; }
.define-snapshot pre { max-height: 260px; min-height: 120px; padding: 12px; background: var(--surface-soft); border: 1px solid var(--line); border-radius: 4px; }
.define-editor-dialog pre { max-width: 100%; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; line-height: 1.65; }
@media (max-width: 600px) {
  .define-editor-dialog .irr-actions { display: flex; flex-wrap: wrap; gap: 8px; }
}
</style>
