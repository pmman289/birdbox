<script setup lang="ts">
import { computed, useId, ref, toRaw, watch } from "vue";

import type {
  AddressFamily,
  ChannelPolicy,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
  PolicyFunctionStep,
} from "@birdbox/contracts/inventory";

import { insertFunction, MAX_FUNCTION_STEPS } from "./channel-policy";
import { blockedPolicySteps } from "@birdbox/contracts/policy-order";
import type { ResourceWorkspaceTarget } from "../shared/events";
import { resourceScopeShortLabel } from "../shared/resource-scope";

const fieldId = useId();
const props = withDefaults(defineProps<{
  family: AddressFamily;
  direction: "import" | "export";
  policy: ChannelPolicy;
  exportDefineId: string | null;
  functions: PolicyFunction[];
  filters: PolicyFilter[];
  defines: PolicyDefine[];
  disabled: boolean;
  showPolicyAction?: boolean;
  allowExportCidr?: boolean;
  createDefine?: boolean;
  editorKey?: string;
  resourceFilterLabel?: string;
  inlineFilterLabel?: string;
  inlineFilterSourceLabel?: string;
  inlineFilterHelp?: string;
}>(), {
  showPolicyAction: true,
  allowExportCidr: true,
  editorKey: "",
  resourceFilterLabel: "引用已有 Filter",
  inlineFilterLabel: "当前项编写",
  inlineFilterSourceLabel: "当前项 Filter 规则",
  inlineFilterHelp: "源码仅绑定当前项，不会创建共享 Filter。",
});

const emit = defineEmits<{
  "create-define": [];
  "update:policy": [policy: ChannelPolicy];
  "update:exportDefineId": [defineId: string | null];
  "open-policy-action": [];
}>();
const selectedFunctionId = ref("");
const inlineFilterEditor = ref<HTMLTextAreaElement | null>(null);
const inlineFilterLine = ref(1);
const inlineFilterColumn = ref(1);

const label = computed(() => props.family === "ipv4" ? "IPv4" : "IPv6");
const directionLabel = computed(() => props.direction === "import" ? "导入" : "导出");
const callableFunctions = computed(() => props.functions.filter((resource) => resource.callable));
const functionSteps = computed(() => props.policy.steps.filter((step): step is PolicyFunctionStep => step.type === "function"));
const selectedFunctionIds = computed(() => new Set(functionSteps.value.map((step) => step.functionId)));
const availableFunctions = computed(() => callableFunctions.value.filter((resource) => !selectedFunctionIds.value.has(resource.id)));
const functionMap = computed(() => new Map(callableFunctions.value.map((resource) => [resource.id, resource])));
const orderedSteps = computed(() => props.policy.steps.length
  ? props.policy.steps
  : [{ type: "form" as const }]);

// Switching editor modes must not silently discard a typed Filter or
// Function ordering. These alternatives never enter the submitted policy.
let previousSteps: ChannelPolicy["steps"] = [];
let previousFilter: string | null = null;
let previousSource: string | null = null;
let customInline = false;
let emitted: ChannelPolicy | undefined;
watch(() => props.policy, value => {
  if (toRaw(value) === emitted) return;
  previousSteps = [];
  previousFilter = previousSource = null;
  customInline = false;
  selectedFunctionId.value = "";
});
const atLimit = computed(() => functionSteps.value.length >= MAX_FUNCTION_STEPS);
const blocked = computed(() => blockedPolicySteps(props.policy));

function updatePolicy(patch: Partial<ChannelPolicy>): void {
  emitted = { ...props.policy, ...patch };
  emit("update:policy", emitted);
}
function setMode(mode: "combined" | "custom"): void {
  if (mode === "custom") {
    previousSteps = props.policy.steps;
    updatePolicy({ mode, steps: [], filterId: customInline ? null : previousFilter, inlineFilterSource: customInline ? previousSource : null });
    return;
  }
  customInline = props.policy.inlineFilterSource != null;
  if (customInline) previousSource = props.policy.inlineFilterSource;
  else previousFilter = props.policy.filterId;
  const steps = previousSteps.slice();
  if (!steps.some(step => step.type === "form")) steps.push({ type: "form" });
  updatePolicy({ mode, steps, filterId: null, inlineFilterSource: null });
}

function setFormAction(value: string): void {
  const formAction = props.direction === "import"
    ? (value === "none" ? "none" : "all")
    : (value === "all" || value === "cidr" ? value : "none");
  updatePolicy({ formAction });
  if (props.direction === "export" && formAction !== "cidr") emit("update:exportDefineId", null);
}

function setFilter(value: string): void {
  updatePolicy({ filterId: value || null, inlineFilterSource: null });
}

function setInlineFilterSource(value: string): void {
  updatePolicy({ filterId: null, inlineFilterSource: value });
}

function useInlineFilter(): void {
  previousFilter = props.policy.filterId;
  updatePolicy({ filterId: null, inlineFilterSource: previousSource ?? "" });
}

function useResourceFilter(): void {
  previousSource = props.policy.inlineFilterSource;
  updatePolicy({ filterId: previousFilter, inlineFilterSource: null });
}

const inlineFilterLineNumbers = computed(() => {
  const count = Math.max(1, (props.policy.inlineFilterSource ?? "").split("\n").length);
  return Array.from({ length: count }, (_, index) => index + 1).join("\n");
});

function updateInlineFilterCursor(): void {
  const editor = inlineFilterEditor.value;
  if (!editor) return;
  const before = editor.value.slice(0, editor.selectionStart);
  const lines = before.split("\n");
  inlineFilterLine.value = lines.length;
  inlineFilterColumn.value = (lines.at(-1)?.length ?? 0) + 1;
}

function replaceInlineFilterSource(start: number, end: number, text: string, cursor: number): void {
  const editor = inlineFilterEditor.value;
  if (!editor) return;
  editor.setRangeText(text, start, end, "end");
  editor.setSelectionRange(cursor, cursor);
  setInlineFilterSource(editor.value);
  updateInlineFilterCursor();
}

function handleInlineFilterKeydown(event: KeyboardEvent): void {
  const editor = inlineFilterEditor.value;
  if (!editor || event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Tab") {
    event.preventDefault();
    replaceInlineFilterSource(editor.selectionStart, editor.selectionEnd, "  ", editor.selectionStart + 2);
    return;
  }
  if (event.key !== "Enter") return;
  event.preventDefault();
  const start = editor.selectionStart;
  const before = editor.value.slice(0, start);
  const indent = before.slice(before.lastIndexOf("\n") + 1).match(/^\s*/)?.[0] ?? "";
  replaceInlineFilterSource(start, editor.selectionEnd, `\n${indent}`, start + indent.length + 1);
}

function setFunctionAction(functionId: string, action: PolicyFunctionStep["action"]): void {
  updatePolicy({
    steps: props.policy.steps.map((step) => step.type === "function" && step.functionId === functionId
      ? { ...step, action }
      : step),
  });
}

function addFunction(functionId: string): void {
  if (!availableFunctions.value.some(item => item.id === functionId) || atLimit.value) return;
  updatePolicy(insertFunction(props.policy, functionId));
  selectedFunctionId.value = "";
}

function removeFunction(functionId: string): void {
  updatePolicy({ steps: props.policy.steps.filter((step) => step.type !== "function" || step.functionId !== functionId) });
}

function moveStep(index: number, offset: -1 | 1): void {
  const target = index + offset;
  if (target < 0 || target >= props.policy.steps.length) return;
  const steps = [...props.policy.steps];
  const current = steps[index];
  const replacement = steps[target];
  if (!current || !replacement) return;
  steps[index] = replacement;
  steps[target] = current;
  updatePolicy({ steps });
}

function stepTitle(step: ChannelPolicy["steps"][number]): string {
  if (step.type === "form") return "系统策略";
  return functionMap.value.get(step.functionId)?.label ?? functionMap.value.get(step.functionId)?.name ?? step.functionId;
}

function stepSubtitle(step: ChannelPolicy["steps"][number]): string {
  if (step.type === "form") {
    if (props.direction === "import") return props.policy.formAction === "none" ? "不导入" : "导入所有";
    if (props.policy.formAction === "all") return "导出所有";
    if (props.policy.formAction === "cidr") return "指定 CIDR";
    return "不导出";
  }
  const resource = functionMap.value.get(step.functionId);
  return resource ? `${resource.name}() · ${resourceScopeShortLabel(resource)}` : step.functionId;
}

function openResource(target: ResourceWorkspaceTarget): void {
  window.dispatchEvent(new CustomEvent("birdbox:workspace-resource-open", { detail: { target } }));
}
</script>

<template>
  <section class="policy-block" :data-direction="direction">
    <div class="policy-heading">
      <div><span>{{ direction }}</span><h3>{{ directionLabel }}策略</h3></div>
      <small v-if="direction === 'export'">{{ disabled || policy.mode === "custom" ? "可视化配置已暂停" : "可视化配置生效" }}</small>
    </div>
    <div class="segmented-control" role="radiogroup" :aria-label="`${label} ${directionLabel}策略模式`">
      <label><input type="radio" :name="`${fieldId}-mode`" value="combined" :checked="policy.mode !== 'custom'" :disabled="disabled" @change="setMode('combined')"><span>可视化</span></label>
      <label><input type="radio" :name="`${fieldId}-mode`" value="custom" :checked="policy.mode === 'custom'" :disabled="disabled" @change="setMode('custom')"><span>自定义</span></label>
    </div>

    <div v-if="policy.mode !== 'custom'" class="policy-mode-fields">
      <div class="field-label-row">
        <span>策略步骤</span>
        <span class="policy-step-actions">
          <button v-if="showPolicyAction !== false" class="secondary-button compact-command compact-action-button" type="button" title="添加路由属性动作" :disabled="disabled || atLimit" @click="emit('open-policy-action')">+ 属性动作</button>
          <button class="compact-icon manage-hint" type="button" title="前往资源管理 Tab 管理 Function" aria-label="前往资源管理 Tab 管理 Function" @click="openResource('functions')">?</button>
        </span>
      </div>
      <div class="function-picker">
        <div v-if="blocked" class="policy-order-warning" role="alert">
          <strong>{{ label }} {{ directionLabel }} · {{ blocked.message }}</strong>
          <button class="secondary-button compact-command" type="button" data-field="policyOrder" :disabled="disabled"
            @click="updatePolicy({ steps: [...functionSteps, { type: 'form' }] })">将系统策略移至末尾</button>
        </div>
        <div v-for="(step, index) in orderedSteps" :key="step.type === 'form' ? 'form' : step.functionId" class="function-step selected" :class="{ 'form-step': step.type === 'form' }">
          <span class="step-order">{{ index + 1 }}</span>
          <span class="step-lock" :class="{ function: step.type === 'function' }" aria-hidden="true">{{ step.type === "form" ? "F" : "ƒ" }}</span>
          <span class="step-name"><strong>{{ stepTitle(step) }}</strong><small>{{ stepSubtitle(step) }}</small><small v-if="blocked && index > blocked.index" class="field-error">不会执行</small></span>
          <select v-if="step.type === 'function'" :value="step.action" :disabled="disabled" :aria-label="`${stepTitle(step)} 命中动作`" @change="setFunctionAction(step.functionId, ($event.currentTarget as HTMLSelectElement).value as PolicyFunctionStep['action'])">
            <option value="accept">accept</option><option value="reject">reject</option><option value="execute">仅执行</option>
          </select>
          <span v-else class="step-action-static">系统策略</span>
          <span class="step-moves">
            <button type="button" title="上移" aria-label="上移策略步骤" :disabled="disabled || index === 0" @click="moveStep(index, -1)">↑</button>
            <button type="button" title="下移" aria-label="下移策略步骤" :disabled="disabled || index === orderedSteps.length - 1" @click="moveStep(index, 1)">↓</button>
            <button v-if="step.type === 'function'" type="button" title="移除" aria-label="移除 Function" :disabled="disabled" @click="removeFunction(step.functionId)">×</button>
          </span>
        </div>
        <p v-if="atLimit" class="field-help" role="status">最多可组合 {{ MAX_FUNCTION_STEPS }} 个 Function。</p>
        <div class="function-step-add">
          <select v-model="selectedFunctionId" aria-label="可用 Function" :disabled="disabled || atLimit || availableFunctions.length === 0">
            <option value="">选择可用 Function</option>
            <option v-for="resource in availableFunctions" :key="resource.id" :value="resource.id">{{ resource.label ?? resource.name }} · {{ resource.name }}()</option>
          </select>
          <button type="button" title="添加 Function" aria-label="添加 Function" :disabled="disabled || atLimit || !selectedFunctionId" @click="addFunction(selectedFunctionId)">+</button>
        </div>
      </div>
      <div class="policy-form-fields single-field">
        <div class="field"><label :for="fieldId + '-formAction'">可视化策略动作</label><select :id="fieldId + '-formAction'" :value="policy.formAction" :disabled="disabled" @change="setFormAction(($event.currentTarget as HTMLSelectElement).value)">
            <template v-if="direction === 'import'"><option value="all">导入所有</option><option value="none">不导入</option></template>
            <template v-else><option value="none">不导出</option><option value="all">导出所有</option><option v-if="allowExportCidr" value="cidr">导出指定 CIDR Define</option></template>
          </select>
        </div>
      </div>
      <div v-if="direction === 'export' && policy.formAction === 'cidr'" class="policy-form-fields">
        <div class="field">
          <div class="field-label-row">
            <label :for="fieldId + '-exportDefineId'">{{ label }} CIDR Define</label>
            <button v-if="createDefine" class="secondary-button compact-command" type="button" :disabled="disabled"
              @click="emit('create-define')">新建 Define</button>
          </div>
          <div class="select-actions prefix-select-actions">
            <select :id="fieldId + '-exportDefineId'" :value="exportDefineId ?? ''" :disabled="disabled" required @change="emit('update:exportDefineId', ($event.currentTarget as HTMLSelectElement).value || null)">
              <option value="">不导出 CIDR</option>
              <option v-for="resource in defines" :key="resource.id" :value="resource.id">{{ resource.label }} · {{ resource.name }} · {{ resourceScopeShortLabel(resource) }}</option>
            </select>
            <button class="compact-icon manage-hint" type="button" title="前往资源管理 Tab 管理 Define" aria-label="前往资源管理 Tab 管理 Define" @click="openResource('defines')">?</button>
          </div>
        </div>
      </div>
    </div>

    <div v-else class="policy-mode-fields">
      <div class="segmented-control" role="radiogroup" aria-label="Filter 来源">
        <label><input type="radio" :name="`${fieldId}-filter-source`" :checked="policy.inlineFilterSource == null" :disabled="disabled" @change="useResourceFilter"><span>{{ resourceFilterLabel }}</span></label>
        <label><input type="radio" :name="`${fieldId}-filter-source`" :checked="policy.inlineFilterSource != null" :disabled="disabled" @change="useInlineFilter"><span>{{ inlineFilterLabel }}</span></label>
      </div>
      <div v-if="policy.inlineFilterSource == null" class="field-label-row"><label :for="fieldId + '-filterId'">完整 Filter</label><button class="compact-icon manage-hint" type="button" title="前往资源管理 Tab 管理 Filter" aria-label="前往资源管理 Tab 管理 Filter" @click="openResource('filters')">?</button></div>
      <select :id="fieldId + '-filterId'" v-if="policy.inlineFilterSource == null" :value="policy.filterId ?? ''" :disabled="disabled" required @change="setFilter(($event.currentTarget as HTMLSelectElement).value)">
        <option value="">选择 Filter</option>
        <option v-for="resource in filters" :key="resource.id" :value="resource.id">{{ resource.label ?? resource.name }} · {{ resource.name }} · {{ resourceScopeShortLabel(resource) }}</option>
      </select>
      <div v-else class="field"><label :for="fieldId + '-inlineFilter'">{{ inlineFilterSourceLabel }}</label>
        <div class="code-input inline-filter-code-input">
          <pre class="code-input-lines" aria-hidden="true">{{ inlineFilterLineNumbers }}</pre>
          <textarea :id="fieldId + '-inlineFilter'" ref="inlineFilterEditor" :data-policy-editor="editorKey || undefined" :value="policy.inlineFilterSource" class="policy-source-editor" required :disabled="disabled" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" placeholder="if net ~ [ 192.0.2.0/24 ] then accept;" @input="setInlineFilterSource(($event.currentTarget as HTMLTextAreaElement).value); updateInlineFilterCursor()" @keydown="handleInlineFilterKeydown" @click="updateInlineFilterCursor" @keyup="updateInlineFilterCursor"></textarea>
          <div class="code-input-status"><span>BIRD</span><span>Ln {{ inlineFilterLine }}, Col {{ inlineFilterColumn }}</span></div>
        </div>
        <small class="field-help">{{ inlineFilterHelp }}</small>
      </div>
    </div>
  </section>
</template>
