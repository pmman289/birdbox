<script setup lang="ts">
import { closeDialog, isDialogActive, showDialog } from "../shared/dialog-motion";
import FormHeader from "../shared/FormHeader.vue";
import DeploymentFailure from "../shared/DeploymentFailure.vue";
import { deploymentFailure, type FailureDetails } from "../shared/deployment-failure";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";

import type {
  EditorScopeNode, SourcePolicyEditorContext, SourcePolicyPreviewResponse, SourcePolicyManualPlan,
  SourcePolicyMutationResponse, SourcePolicyTaskList,
} from "@birdbox/contracts/api";
import type { PolicyDefine, SourcePolicyEgress } from "@birdbox/contracts/inventory";

import { useDashboardStore, loadDashboard } from "../dashboard/dashboard-store";
import MultiNodeScopeField from "../shared/MultiNodeScopeField.vue";
import { api, ApiError } from "../shared/api-client";
import {
  deleteScopeWarning, managementLabels, matchingScope, planSummary, planTargets, verifiedPlans, verifiedRuleChanges,
  type PlanOperation, type PlanTargets, type PlanField,
} from "./source-policy-plans";
import { assertTaskList, validTasks } from "./source-policy-tasks";
import SourcePolicyRuleReview from "./SourcePolicyRuleReview.vue";
import SourcePolicyPlanDetails from "./SourcePolicyPlanDetails.vue";
import { assertReviewedResource, describeSavedScope, useEditorRecovery } from "./editor-recovery";
import { copyText } from "../shared/copy-text";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";
import { resourceScopeCompactLabel } from "../shared/resource-scope";

interface DraftGroup {
  id: string;
  egressAddress: string;
  kernelTable: number | null;
  sources: string[];
}

interface Draft {
  nodeIds: string[] | null;
  label: string;
  groups: DraftGroup[];
  copyInternalRoutes: boolean;
  internalDefineIds: string[];
  enabled: boolean;
}

const emit = defineEmits<{ tasks: [resourceId?: string]; committed: [revision: number] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const scopeNodes = shallowRef<EditorScopeNode[]>([]);
const taskResourceId = ref("");
const manualCount = ref(0);
const submitted = ref(false);
const form = ref<HTMLFormElement | null>(null);
const editingId = ref<string | null>(null);
const pending = ref(false);
const failed = shallowRef<FailureDetails | null>(null);
const deleted = ref(false);
const scopeError = ref(false);
const importText = ref("");
const importOpen = ref(false);
const plans = shallowRef<ReturnType<typeof planSummary>[]>([]);
const confirmedPlans = shallowRef(new Map<string, SourcePolicyManualPlan>());
const selectedPlanIndex = ref(0);
// A background plan is advisory. An explicit review supersedes it without
// disabling the submit button between pointerdown and click.
const previewPhase = ref<"plan" | "request" | null>(null);
const previewPending = computed(() => previewPhase.value !== null);
const submitBlocked = computed(() => pending.value || previewPhase.value === "request" || !contextReady.value || !!conflict.value);
const previewError = ref("");
const reviewed = shallowRef<SourcePolicyPreviewResponse | null>(null);
const inventoryRevision = ref<number | null>(null), contextReady = ref(false), contextPending = ref(false);
const recovery = useEditorRecovery<SourcePolicyEditorContext>(() => "source-policies", editingId);
const { comparison, conflict, status: recoveryStatus } = recovery;
const initialResource = ref<SourcePolicyEgress | null>(null), savedSignature = ref("");
let editorGeneration = 0;
const { dashboard } = useDashboardStore();
let previewTimer: number | null = null;
let previewGeneration = 0;
let previewController: AbortController | null = null;

const draft = reactive<Draft>({
  nodeIds: null,
  label: "",
  groups: [],
  copyInternalRoutes: true,
  internalDefineIds: [],
  enabled: true,
});
const draftSignature = computed(() => JSON.stringify(draft));
const dirty = computed(() => !deleted.value && draftSignature.value !== savedSignature.value);
const affectedNodeIds = computed(() => [...new Set([...(initialResource.value ? initialResource.value.nodeIds ?? nodes.value.map(n => n.id) : []), ...(draft.nodeIds ?? nodes.value.map(n => n.id))])]);

async function loadContext(compare = false): Promise<void> {
  const request = ++editorGeneration;
  contextPending.value = true; previewError.value = "";
  try {
    const result = await recovery.read(undefined, inventoryRevision.value);
    if (request !== editorGeneration || !isDialogActive(dialog.value)) return;
    if (compare || JSON.stringify(result.resource) !== JSON.stringify(initialResource.value)) {
      invalidatePreview(); recovery.compare(result);
      previewError.value = "服务端配置已变化。请对比后采用最新配置，或保留草稿重新预检。";
    } else {
      inventoryRevision.value = result.inventoryRevision;
      scopeNodes.value = result.scopeNodes;
      const untouched = !editingId.value && !dirty.value;
      contextReady.value = true;
      if (!editingId.value && Array.isArray(draft.nodeIds) && !draft.nodeIds.length) {
        draft.nodeIds = nodes.value.map(node => node.id);
        if (untouched) savedSignature.value = draftSignature.value;
      }
      void refreshPreview();
    }
  } catch (error) { if (request === editorGeneration) previewError.value = error instanceof Error ? error.message : "读取版本失败"; }
  finally { if (request === editorGeneration) contextPending.value = false; }
}
function keepDraft(): void {
  if (!comparison.value) return;
  editingId.value = comparison.value.resource?.id ?? null;
  scopeNodes.value = comparison.value.scopeNodes;
  manualCount.value = 0;
  taskResourceId.value = editingId.value ?? "";
  if (!comparison.value.resource) savedSignature.value = "";
  else savedSignature.value = JSON.stringify(draftFromResource(comparison.value.resource));
  initialResource.value = comparison.value.resource; inventoryRevision.value = comparison.value.inventoryRevision;
  recovery.clear(); contextReady.value = true; previewError.value = ""; invalidatePreview();
  void refreshPreview();
}
function adoptRemote(): void { if (comparison.value?.resource) open(comparison.value.resource); }

const editing = computed(() => editingId.value !== null && !deleted.value);
const inventory = computed(() => dashboard.value?.inventory ?? null);
const nodes = computed(() => {
  const all = scopeNodes.value;
  // Legacy SSH nodes can be retired from existing mappings. New mappings
  // support only Agent and local nodes.
  if (editingId.value !== null) return all;
  return all.filter((node) => node.transport !== "ssh");
});
const nodeNames = computed(() => new Map(nodes.value.map((node) => [node.id, node.name])));
const defines = computed(() => (inventory.value?.defines ?? []).filter((item) => item.type === "cidr4" && item.enabled));
const selectedPlan = computed(() => plans.value[selectedPlanIndex.value] ?? plans.value[0] ?? null);
const expired = computed(() => inventoryRevision.value !== null
  && (dashboard.value?.inventoryRevision ?? 0) > inventoryRevision.value);
const confirmedPlan = computed(() => {
  const selected = selectedPlan.value;
  if (!selected || selected.resourceId !== editingId.value || dirty.value || expired.value || pending.value
    || conflict.value || contextPending.value || !contextReady.value || inventoryRevision.value === null) return null;
  return confirmedPlans.value.get(selected.nodeId) ?? null;
});
const hasAgent = computed(() => plans.value.some(plan => plan.management === "agent"));
const planTitle = computed(() => {
  if (confirmedPlan.value) return "已核对的系统规则与配置";
  if (submitted.value) return "已提交 · 系统规则摘要";
  if (reviewed.value) return reviewed.value.valid ? "预检通过 · 尚未应用" : "预检未通过 · 不可执行";
  return "草稿示意 · 尚未预检";
});
const canReadPlan = computed(() => editing.value && !dirty.value && !reviewed.value && !conflict.value
  && !pending.value && !contextPending.value && contextReady.value && !previewPending.value
  && selectedPlan.value?.management !== "agent" && !confirmedPlan.value && !expired.value && initialResource.value?.enabled);

function affectedScope(): PlanTargets {
  return planTargets(scopeNodes.value, draft.nodeIds, initialResource.value ? initialResource.value.nodeIds : []);
}

function showTasks() {
  confirmedPlans.value = new Map();
  emit("tasks", taskResourceId.value || editingId.value || undefined);
}

function acceptReceipt(
  result: Pick<SourcePolicyMutationResponse, "manualPlans" | "manualTasks" | "inventoryRevision">,
  id: string, operation: PlanOperation, targets: PlanTargets,
) {
  const checked = verifiedPlans(result.manualPlans, id, operation, targets);
  if (!checked || !validTasks(result.manualTasks) || !Number.isSafeInteger(result.inventoryRevision)
    || Number(result.inventoryRevision) <= Number(inventoryRevision.value)) {
    throw new ApiError("保存回执与预检版本或计划不一致，请核对最新库存。", { unknownOutcome: true });
  }
  // A mutation response can contain legacy executable content. A task may
  // change or be acknowledged before the operator reaches it. Keep counts only.
  inventoryRevision.value = result.inventoryRevision;
  taskResourceId.value = id;
  submitted.value = true;
  manualCount.value = result.manualTasks.filter(task => task.resourceId === id).length;
  plans.value = result.manualPlans.map(planSummary);
  selectedPlanIndex.value = 0;
  emit("committed", Number(result.inventoryRevision));
}

async function readSavedPlan(copy?: { plan: SourcePolicyManualPlan; field: PlanField }) {
  const id = editingId.value;
  const summary = selectedPlan.value;
  if (copy ? copy.plan !== confirmedPlan.value : !canReadPlan.value) return;
  if (previewPending.value || !id || !summary || summary.resourceId !== id) return;
  const request = ++previewGeneration;
  const current = () => request === previewGeneration && isDialogActive(dialog.value) && selectedPlan.value === summary;
  confirmedPlans.value = new Map();
  const controller = new AbortController();
  previewController = controller;
  previewPhase.value = "request";
  previewError.value = "";
  try {
    const tasks = await api<SourcePolicyTaskList>("/api/source-policy-tasks", { signal: controller.signal });
    if (!current()) return;
    assertTaskList(tasks, inventoryRevision.value ?? 1);
    if (tasks.tasks.some(task => task.resourceId === id && task.nodeId === summary.nodeId)) {
      showTasks();
      return;
    }
    const path = `/api/source-policies/${encodeURIComponent(id)}/plan?nodeId=${encodeURIComponent(summary.nodeId)}`;
    const response = await api<{ plan: SourcePolicyManualPlan; inventoryRevision: number }>(path, { signal: controller.signal });
    if (!current()) return;
    const latest = await recovery.read(controller.signal, inventoryRevision.value);
    if (!current()) return;
    if (!latest.resource || tasks.inventoryRevision !== inventoryRevision.value || response.inventoryRevision !== inventoryRevision.value
      || latest.inventoryRevision !== inventoryRevision.value || JSON.stringify(latest.resource) !== JSON.stringify(initialResource.value)) {
      invalidatePreview();
      recovery.compare(latest);
      previewError.value = "库存已变化，请先核对最新配置，再读取已生效计划。";
      return;
    }
    const { plan } = response;
    const target = planTargets(latest.scopeNodes, latest.resource.nodeIds).get(summary.nodeId);
    if (!target || target === "agent" || target !== summary.management || !latest.resource.enabled
      || !verifiedPlans([plan], id, "reconcile", new Map([[summary.nodeId, target]]))
      || plan.resourceLabel !== latest.resource.label
      || plan.nodeName !== latest.scopeNodes.find(node => node.id === summary.nodeId)?.name
      || !["linux", "openwrt"].includes(plan.platform) || !Array.isArray(plan.instructions)
      || !Array.isArray(plan.removeManagedRules)) throw new Error("计划与已保存的节点不匹配，请刷新后重试。");
    if (copy) {
      const text = plan[copy.field];
      if (!text || text !== copy.plan[copy.field]) throw new Error("计划内容已变化，请重新读取并核对。");
      try {
        await copyText(text);
        dispatchToast(copy.field === "systemdUnit" ? "systemd unit 已复制" : "脚本已复制", "success");
      } catch {
        dispatchToast("浏览器不允许访问剪切板，请手动选择脚本复制。", "error");
      }
      if (!current()) return;
    }
    confirmedPlans.value = new Map([[plan.nodeId, plan]]);
    plans.value = plans.value.map(item => item.nodeId === plan.nodeId ? planSummary(plan) : item);
  } catch (error) {
    if (current()) {
      previewError.value = error instanceof Error ? error.message : "读取已生效计划失败";
      dispatchToast(previewError.value, "error");
    }
  } finally {
    if (request === previewGeneration) { previewPhase.value = null; previewController = null; }
  }
}

function defineEntries(define: PolicyDefine): string {
  return define.type === "expression" ? "" : define.entries.join(", ");
}

const fieldMappings = [
  [/至少选择一个|可用范围|不存在的节点/, "sourcePolicyNodeScope"],
  [/源地址出口映射名称/, "sourcePolicyLabel"],
  [/出口组|出口地址/, "sourcePolicyGroup"],
  [/内核路由表|table ID|保留内核路由表/, "sourcePolicyGroup"],
  [/源地址|源 CIDR/, "sourcePolicyGroup"],
  [/内部路由 Define/, "sourcePolicyInternalDefines"],
] as const;

function emptyGroup(): DraftGroup {
  return { id: "", egressAddress: "", kernelTable: null, sources: [""] };
}

function invalidatePreview(): void {
  previewGeneration += 1;
  previewController?.abort();
  previewController = null;
  if (previewTimer !== null) window.clearTimeout(previewTimer);
  previewTimer = null;
  previewPhase.value = null;
  reviewed.value = null;
  submitted.value = false;
  plans.value = [];
  confirmedPlans.value = new Map();
}

function draftFromResource(resource: SourcePolicyEgress | null): Draft {
  return {
    nodeIds: resource?.nodeIds === null
      ? null
      : resource?.nodeIds
        ? [...resource.nodeIds]
        : (nodes.value.length ? nodes.value.map((node) => node.id) : []),
    label: resource?.label ?? "",
    groups: resource?.groups.map((group) => ({ id: group.id, egressAddress: group.egressAddress, kernelTable: group.kernelTable, sources: [...group.sources] })) ?? [emptyGroup()],
    copyInternalRoutes: resource?.copyInternalRoutes ?? true,
    internalDefineIds: resource?.internalDefineIds ? [...resource.internalDefineIds] : [],
    enabled: resource?.enabled ?? true,
  };
}

function setDraft(resource: SourcePolicyEgress | null): void {
  editingId.value = resource?.id ?? null;
  Object.assign(draft, draftFromResource(resource));
}

function open(resource: SourcePolicyEgress | null): void {
  failed.value = null;
  if (pending.value) return;
  invalidatePreview();
  editorGeneration++; contextReady.value = false; inventoryRevision.value = null; recovery.clear();
  initialResource.value = resource ? JSON.parse(JSON.stringify(resource)) as SourcePolicyEgress : null;
  deleted.value = false;
  taskResourceId.value = resource?.id ?? "";
  manualCount.value = 0;
  scopeNodes.value = [];
  scopeError.value = false;
  plans.value = [];
  selectedPlanIndex.value = 0;
  previewError.value = "";
  setDraft(resource);
  savedSignature.value = draftSignature.value;
  importText.value = "";
  importOpen.value = false;
  if (form.value) clearFormValidation(form.value);
  showDialog(dialog.value);
  void nextTick(() => {
    const content = dialog.value?.querySelector<HTMLElement>(".source-policy-content"); if (content) content.scrollTop = 0;
    document.querySelector<HTMLInputElement>("#sourcePolicyLabel")?.focus({ preventScroll: true });
  });
  void loadContext();
}


function close(): void {
  if (pending.value) return;
  if (dirty.value && !window.confirm("放弃尚未保存的源地址出口映射修改？")) return;
  editorGeneration++;
  previewController?.abort();
  if (previewTimer !== null) window.clearTimeout(previewTimer);
  closeDialog(dialog.value, invalidatePreview);
}
function openRuntime(): void {
  if (editingId.value && !pending.value) window.dispatchEvent(new CustomEvent("birdbox:source-policy-runtime-open", { detail: { id: editingId.value } }));
}

async function addGroup(): Promise<void> {
  draft.groups.push(emptyGroup());
  await nextTick();
  document.getElementById(`sourcePolicyGroup${draft.groups.length - 1}`)?.focus();
}

function removeGroup(index: number): void {
  if (draft.groups.length <= 1) {
    dispatchToast("至少保留一个出口组", "error");
    return;
  }
  draft.groups.splice(index, 1);
}

async function addSource(group: DraftGroup, groupIndex: number): Promise<void> {
  group.sources.push("");
  await nextTick();
  document.getElementById(`sourcePolicySource${groupIndex}_${group.sources.length - 1}`)?.focus();
}

function setKernelTable(group: DraftGroup, event: Event): void {
  const value = (event.target as HTMLInputElement).value.trim();
  group.kernelTable = value === "" ? null : Number(value);
}

function removeSource(group: DraftGroup, index: number): void {
  if (group.sources.length <= 1) {
    group.sources[0] = "";
    return;
  }
  group.sources.splice(index, 1);
}

function parseImport(): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(importText.value);
  } catch {
    dispatchToast("批量映射必须是合法 JSON 对象", "error");
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    dispatchToast("批量映射必须是“出口地址 -> 源 CIDR 数组”的对象", "error");
    return;
  }
  const imported: DraftGroup[] = [];
  for (const [egressAddress, sources] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(sources)) {
      dispatchToast(`${egressAddress} 的源地址必须是数组`, "error");
      return;
    }
    imported.push({
      id: draft.groups.find((group) => group.egressAddress === egressAddress)?.id ?? "",
      egressAddress,
      kernelTable: draft.groups.find((group) => group.egressAddress === egressAddress)?.kernelTable ?? null,
      sources: sources.map((source) => String(source)),
    });
  }
  if (!imported.length) {
    dispatchToast("批量映射不能为空", "error");
    return;
  }
  draft.groups = imported;
  importOpen.value = false;
  dispatchToast(`已导入 ${imported.length} 个出口组`, "success");
}

function payload(): Record<string, unknown> {
  return {
    nodeIds: draft.nodeIds,
    label: draft.label,
    groups: draft.groups.map((group) => ({
      id: group.id || undefined,
      egressAddress: group.egressAddress,
      kernelTable: group.kernelTable === null ? undefined : group.kernelTable,
      sources: group.sources.map((source) => source.trim()).filter(Boolean),
    })),
    copyInternalRoutes: draft.copyInternalRoutes,
    internalDefineIds: draft.copyInternalRoutes ? draft.internalDefineIds : [],
    enabled: draft.enabled,
  };
}

function previewReady(): boolean {
  return Boolean(
    draft.label.trim()
    && draft.groups.length
    && draft.groups.every((group) => group.egressAddress.trim() && group.sources.some((source) => source.trim())),
  );
}

async function refreshPreview(preflight = false): Promise<void> {
  if (preflight) failed.value = null;
  if (pending.value) return;
  if (!contextReady.value || conflict.value) return;
  if (preflight && (!form.value || !validateForm(form.value))) return;
  scopeError.value = draft.nodeIds !== null && draft.nodeIds.length === 0;
  if (scopeError.value) { previewError.value = "请至少选择一个下发节点"; return; }
  invalidatePreview();
  const generation = previewGeneration;
  if (!isDialogActive(dialog.value) || deleted.value || !previewReady()) {
    plans.value = [];
    previewError.value = preflight ? "请填写映射名称、出口地址和至少一条源 CIDR。" : "";
    previewPhase.value = null;
    return;
  }
  previewPhase.value = preflight ? "request" : "plan";
  previewError.value = "";
  const controller = new AbortController();
  previewController = controller;
  try {
    const response = await api<SourcePolicyPreviewResponse>("/api/source-policies/preview", {
      headers: { "x-birdbox-preview-trigger": preflight ? "manual" : "auto" },
      method: "POST",
      mutationWait: false,
      signal: controller.signal,
      timeoutMs: 120_000,
      body: JSON.stringify({ ...payload(), ...(preflight ? {} : { mode: "plan" }), inventoryRevision: inventoryRevision.value, id: editingId.value ?? undefined }),
    });
    if (generation === previewGeneration) {
      const targets = affectedScope();
      const id = response.resource?.id;
      if (preflight) assertReviewedResource(response, editingId.value, inventoryRevision.value, [...targets.keys()], draft.nodeIds);
      if (!id || (editingId.value && editingId.value !== id) || response.inventoryRevision !== inventoryRevision.value
        || !matchingScope(draft.nodeIds, response.resource.nodeIds)
        || !verifiedPlans(response.manualPlans, id, editing.value ? "update" : "create", targets)
        || !verifiedRuleChanges(response.ruleChanges, id, targets)) {
        throw new Error("预览与当前映射、节点或规则范围不一致，请重新预检。");
      }
      plans.value = response.manualPlans.map(planSummary);
      selectedPlanIndex.value = 0;
      if (preflight) {
        reviewed.value = { ...response, manualPlans: [] };
        await nextTick();
        const content = dialog.value?.querySelector<HTMLElement>(".source-policy-content"), panel = dialog.value?.querySelector<HTMLElement>("#sourcePolicyPreflight");
        if (content && panel) content.scrollTop += panel.getBoundingClientRect().top - content.getBoundingClientRect().top;
      }
    }
  } catch (error) {
    if (generation === previewGeneration) {
      plans.value = [];
      previewError.value = error instanceof Error ? error.message : "无法生成草稿预览";
      recovery.record(error);
      if (preflight) {
        presentFormError(form.value!, error, fieldMappings);
        await nextTick();
        const content = dialog.value?.querySelector<HTMLElement>(".source-policy-content"); if (content) content.scrollTop = 0;
      }
    }
  } finally {
    if (generation === previewGeneration) {
      previewPhase.value = null;
      previewController = null;
    }
  }
}

watch(selectedPlanIndex, () => { confirmedPlans.value = new Map(); }, { flush: "sync" });
watch(draft, () => {
  if (!isDialogActive(dialog.value) || deleted.value || pending.value) return;
  invalidatePreview();
  plans.value = [];
  previewError.value = "";
  previewTimer = window.setTimeout(() => {
    previewTimer = null;
    void refreshPreview();
  }, 180);
}, { deep: true, flush: "sync" });

async function save(): Promise<void> {
  if (submitBlocked.value || deleted.value) return;
  if (!reviewed.value?.valid) { await refreshPreview(true); return; }
  const targets = affectedScope();
  const manualNodes = [...targets.values()].filter(mode => mode !== "agent").length;
  const notice = manualNodes ? `其中 ${manualNodes} 个节点须另行核对手工规则。` : "Agent 将同步系统规则。";
  if (!window.confirm(`确认将当前映射应用到 ${targets.size} 个节点？` + notice)) return;
  scopeError.value = draft.nodeIds !== null && draft.nodeIds.length === 0;
  if (scopeError.value) {
    document.querySelector<HTMLElement>("#sourcePolicyNodeScope")?.focus();
    dispatchToast("请至少选择一个下发节点", "error");
    return;
  }
  if (!form.value || !validateForm(form.value)) return;
  const candidate = reviewed.value;
  pending.value = true;
  invalidatePreview();
  previewError.value = "";
  const id = editingId.value;
  try {
    const result = await api<SourcePolicyMutationResponse>(id ? `/api/source-policies/${encodeURIComponent(id)}` : "/api/source-policies", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify({ ...candidate.resource, mode: "apply", previewId: candidate.previewId, candidateHash: candidate.candidateHash, inventoryRevision: candidate.inventoryRevision }),
    });
    if (result.resource?.id !== candidate.resource.id || !matchingScope(candidate.resource.nodeIds, result.resource.nodeIds)) {
      throw new ApiError("保存回执与预检资源编号不一致，请核对最新库存。", { unknownOutcome: true });
    }
    acceptReceipt(result, candidate.resource.id, id ? "update" : "create", targets);
    setDraft(result.resource);
    initialResource.value = structuredClone(result.resource); savedSignature.value = draftSignature.value;
    await loadDashboard(draft.nodeIds?.[0] ?? dashboard.value?.node?.id ?? null, dashboard.value?.selectedPeer?.id ?? null).catch(() => dispatchToast("操作已成功，请刷新资源列表", "error"));
    window.dispatchEvent(new CustomEvent("birdbox:resource-tab-select", { detail: { target: "sourcePolicies" } }));
    const manual = manualCount.value > 0;
    dispatchToast((id ? "源地址出口映射已更新" : "源地址出口映射已添加") + (manual ? "，请核对手工规则任务" : hasAgent.value ? "，Agent 系统规则已处理" : "，本次未新增手工任务"), manual ? "" : "success");
  } catch (error) {
    previewError.value = error instanceof Error ? error.message : "应用失败，草稿已保留";
    failed.value = deploymentFailure(error);
    recovery.record(error, candidate.resource.id);
    if (conflict.value) taskResourceId.value = candidate.resource.id;
    presentFormError(form.value, error, fieldMappings);
    await nextTick(); const content = dialog.value?.querySelector<HTMLElement>(".source-policy-content"); if (content) content.scrollTop = 0;
  } finally {
    pending.value = false;
  }
}

async function remove(): Promise<void> {
  if (pending.value || !contextReady.value || conflict.value) return;
  const resource = initialResource.value;
  if (!resource) return;
  let targets: PlanTargets;
  try { targets = planTargets(scopeNodes.value, resource.nodeIds); }
  catch (error) { previewError.value = error instanceof Error ? error.message : "无法核对已保存的节点范围。"; return; }
  const scope = describeSavedScope(scopeNodes.value, resource.nodeIds);
  const warning = dirty.value ? "尚未保存的草稿也会丢弃。" : "";
  if (!window.confirm(`删除已保存的源地址出口映射“${resource.label}”？\n影响 ${scope}。\n` + deleteScopeWarning(targets) + warning)) return;
  pending.value = true;
  invalidatePreview();
  previewError.value = "";
  try {
    const result = await api<Pick<SourcePolicyMutationResponse, "inventoryRevision" | "manualPlans" | "manualTasks">>(`/api/source-policies/${encodeURIComponent(resource.id)}`, { method: "DELETE", body: JSON.stringify({ inventoryRevision: inventoryRevision.value }) });
    acceptReceipt(result, resource.id, "delete", targets);
    deleted.value = true;
    await loadDashboard(dashboard.value?.node?.id ?? null, dashboard.value?.selectedPeer?.id ?? null).catch(() => dispatchToast("操作已成功，请刷新资源列表", "error"));
    const manual = manualCount.value > 0;
    dispatchToast(manual ? "映射集已删除，请核对手工规则任务" : hasAgent.value ? "映射集已删除，Agent 系统规则已处理" : "映射集已删除，本次未新增手工任务", manual ? "" : "success");
  } catch (error) {
    previewError.value = error instanceof Error ? error.message : "删除失败，草稿已保留";
    failed.value = deploymentFailure(error);
    recovery.record(error);
    presentFormError(form.value!, error, fieldMappings);
    await nextTick();
    const content = dialog.value?.querySelector<HTMLElement>(".source-policy-content");
    if (content) content.scrollTop = 0;
  } finally {
    pending.value = false;
  }
}

function copyPlanText(plan: SourcePolicyManualPlan, field: PlanField) {
  if (plan !== confirmedPlan.value || plan.management === "agent" || !plan[field]) return;
  void readSavedPlan({ plan, field });
}

function handleCreate(event: CustomEvent<{ kind: string }>): void {
  if (event.detail.kind === "sourcePolicies" && canSwitch()) open(null);
}

function handleEdit(event: CustomEvent<{ kind: string; id: string }>): void {
  if (event.detail.kind !== "sourcePolicies") return;
  if (isDialogActive(dialog.value) && editingId.value === event.detail.id) return;
  if (!canSwitch()) return;
  const resource = inventory.value?.sourcePolicies.find((item) => item.id === event.detail.id) ?? null;
  if (resource) open(resource);
}

function canSwitch(): boolean { return !pending.value && !(isDialogActive(dialog.value) && dirty.value && !window.confirm("放弃尚未保存的源地址出口映射修改并切换资源？")); }
function beforeUnload(event: BeforeUnloadEvent): void { if (isDialogActive(dialog.value) && dirty.value) { event.preventDefault(); event.returnValue = ""; } }
onMounted(() => {
  window.addEventListener("beforeunload", beforeUnload);
  window.addEventListener("birdbox:resource-create", handleCreate);
  window.addEventListener("birdbox:resource-edit", handleEdit);
});
onBeforeUnmount(() => {
  editorGeneration++; window.removeEventListener("beforeunload", beforeUnload);
  invalidatePreview();
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="sourcePolicyDialog" ref="dialog" class="editor-dialog form-dialog source-policy-editor-dialog" aria-labelledby="sourcePolicyDialogTitle" @cancel.prevent="close">
    <form ref="form" novalidate :aria-busy="pending" :inert="pending" @submit.prevent="save">
      <FormHeader title-id="sourcePolicyDialogTitle" icon="transfer" :title="deleted ? '系统规则清理' : (editing ? '编辑源地址出口映射' : '新增源地址出口映射')" close-label="返回资源列表" :busy="pending" @close="close">
        <span v-if="!deleted" class="source-policy-heading-status">{{ !editing ? '新建草稿' : dirty ? '未保存修改' : '已保存配置' }} · 影响 {{ affectedNodeIds.length }} 个节点 · {{ draft.groups.length }} 个出口组</span><span v-else>检查并清理节点上的系统规则</span>
      </FormHeader>
      <div class="form-body source-policy-content">
        <p v-if="previewError" role="alert" class="protocol-notice protocol-error">{{ previewError }}</p>
        <DeploymentFailure v-if="failed" :report="failed" :mapping="editingId" :allow-preview="!submitBlocked"
          @preview="refreshPreview(true)" />
        <p v-if="recoveryStatus" role="status" class="protocol-notice">{{ recoveryStatus }}</p>
        <div v-if="manualCount || recoveryStatus || deleted && plans.some(plan => plan.management !== 'agent')" class="source-policy-manual">
          <p v-if="recoveryStatus">先核对最新库存和任务，避免重复应用或清理。</p>
          <p v-else-if="manualCount">提交时有 {{ manualCount }} 项待手工处理。关闭窗口后仍可从资源列表查看。旧规则可能继续影响流量出口。</p>
          <p v-else>请核对本机和旧 SSH 节点上是否仍有残留规则。</p>
          <button type="button" class="secondary-button" @click="showTasks">查看手工规则任务</button>
        </div>
        <div v-if="!deleted && (conflict || (!contextReady && !contextPending))" class="source-policy-conflict-actions"><button type="button" class="secondary-button" :disabled="contextPending" @click="loadContext(conflict)">加载最新版本并对比</button></div>
        <section v-if="comparison" class="source-policy-comparison"><h3>版本对比 · 本地草稿仍保留</h3><p v-if="editing && !comparison.resource">此映射集已在服务端删除。保留本地草稿后，可作为新资源重新预检。</p><details><summary>打开时的配置</summary><pre>{{ JSON.stringify(initialResource, null, 2) }}</pre></details><details open><summary>服务端最新配置</summary><pre>{{ comparison.resource ? JSON.stringify(comparison.resource, null, 2) : '此映射集已删除' }}</pre></details><details><summary>我的草稿</summary><pre>{{ JSON.stringify(payload(), null, 2) }}</pre></details><div class="source-policy-conflict-actions"><button v-if="comparison.resource" type="button" class="secondary-button" @click="adoptRemote">采用最新配置</button><button type="button" class="secondary-button" @click="keepDraft">{{ editing && !comparison.resource ? '保留草稿并作为新映射预检' : '保留草稿并重新预检' }}</button></div></section>
        <template v-if="!deleted">
          <div class="source-policy-intro">
            <p class="dialog-note">填写名称、出口地址和源 CIDR 后自动生成示意。应用时将下发 BIRD 配置，Agent 同步系统规则。</p>
            <button v-if="editing && !manualCount && !recoveryStatus" class="secondary-button" type="button" @click="showTasks">查看手工规则任务</button>
            <button v-if="editing" class="secondary-button" type="button" :disabled="pending" @click="openRuntime">查看已保存运行态</button>
          </div>
          <div class="dialog-grid">
            <div class="field full-width"><label for="sourcePolicyLabel">映射集名称</label><input id="sourcePolicyLabel" v-model.trim="draft.label" maxlength="80" required placeholder="例如：公网业务出口"></div>
            <MultiNodeScopeField id="sourcePolicyNodeScope" v-model="draft.nodeIds" :nodes="nodes" :invalid="scopeError" @change="scopeError = false" />
            <section id="sourcePolicyGroup" class="source-policy-groups field full-width" tabindex="-1" aria-labelledby="sourcePolicyGroupsTitle">
              <div class="source-policy-section-head"><div><h3 id="sourcePolicyGroupsTitle">出口组</h3><small>一个出口可绑定多个源 IPv4 网段，每个源网段只能指向一个出口。</small></div><button class="secondary-button compact-command" type="button" @click="addGroup">+ 出口组</button></div>
              <div v-for="(group, groupIndex) in draft.groups" :key="group.id || groupIndex" class="source-policy-group">
                <div class="source-policy-group-head">
                  <div class="field"><label :for="`sourcePolicyGroup${groupIndex}`">出口地址</label><input :id="`sourcePolicyGroup${groupIndex}`" v-model.trim="group.egressAddress" required pattern="(?:\d{1,3}\.){3}\d{1,3}" placeholder="例如 192.0.2.1"></div>
                  <div class="field source-policy-table-field"><label :for="`sourcePolicyKernelTable${groupIndex}`">Linux 路由表</label><input :id="`sourcePolicyKernelTable${groupIndex}`" :value="group.kernelTable ?? ''" type="number" min="1" max="2147483647" inputmode="numeric" placeholder="留空自动分配" @input="setKernelTable(group, $event)"><small>手动指定时，请避开系统和已有映射占用的表号。</small></div>
                  <button v-if="draft.groups.length > 1" class="text-danger-button" type="button" @click="removeGroup(groupIndex)">删除出口组</button>
                </div>
                <div class="source-policy-source-list"><div class="source-policy-list-label">源 CIDR <span>{{ group.sources.length }} 条</span></div><div v-for="(_source, sourceIndex) in group.sources" :key="`${groupIndex}:${sourceIndex}`" class="source-policy-source-row"><input :id="`sourcePolicySource${groupIndex}_${sourceIndex}`" :aria-label="`出口组 ${groupIndex + 1} 源 CIDR ${sourceIndex + 1}`" v-model.trim="group.sources[sourceIndex]" required pattern="(?:\d{1,3}\.){3}\d{1,3}/\d{1,2}" placeholder="例如 198.51.100.0/24"><button class="row-edit-button" type="button" title="删除源 CIDR" aria-label="删除源 CIDR" @click="removeSource(group, sourceIndex)">×</button></div><button class="secondary-button compact-command" type="button" @click="addSource(group, groupIndex)">+ 添加源 CIDR</button></div>
              </div>
              <div v-if="!draft.groups.length" class="empty-cell">请至少添加一个出口组</div>
              <details class="source-policy-import" :open="importOpen" @toggle="importOpen = ($event.target as HTMLDetailsElement).open"><summary>批量导入 JSON 映射</summary><textarea v-model="importText" aria-label="批量导入 JSON 映射" rows="6" spellcheck="false" placeholder="{\n  &quot;192.0.2.1&quot;: [&quot;198.51.100.0/24&quot;]\n}"></textarea><button class="secondary-button compact-command" type="button" @click="parseImport">解析并替换出口组</button></details>
            </section>
            <section class="source-policy-internal full-width"><label class="toggle-row" for="sourcePolicyCopyInternal"><span><strong>复制内部路由</strong><small>将选中的 IPv4 CIDR Define 复制到每个策略表，避免内网目的地址走默认出口。</small></span><input id="sourcePolicyCopyInternal" v-model="draft.copyInternalRoutes" type="checkbox"><i aria-hidden="true"></i></label><div v-if="draft.copyInternalRoutes" id="sourcePolicyInternalDefines" class="source-policy-define-list field" tabindex="-1"><label v-for="define in defines" :key="define.id" class="source-policy-define-option"><input v-model="draft.internalDefineIds" type="checkbox" :value="define.id"><span><strong>{{ define.label }}</strong><code>{{ defineEntries(define) }}</code></span><small>{{ define.nodeIds === null ? "所有节点" : resourceScopeCompactLabel(define, nodeNames) }}</small></label><p v-if="!defines.length" class="field-error">没有可用的 IPv4 CIDR Define</p></div></section>
            <label class="toggle-row full-width" for="sourcePolicyEnabled"><span><strong>启用映射集</strong></span><input id="sourcePolicyEnabled" v-model="draft.enabled" type="checkbox"><i aria-hidden="true"></i></label>
          </div>
          <section v-if="reviewed" id="sourcePolicyPreflight" class="protocol-preview" aria-live="polite">
            <h3>{{ reviewed.valid ? '预检通过 · 请确认变更后应用' : '预检未通过 · 请修正后重试' }}</h3>
            <p>影响 {{ reviewed.configs?.length ?? 0 }} 个节点。表号与规则优先级已绑定到本次候选。</p>
            <SourcePolicyRuleReview :changes="reviewed.ruleChanges" :names="nodeNames" />
            <h4>BIRD 配置变更</h4>
            <details v-for="item in reviewed.configs" :key="item.nodeId" :open="!item.validation.ok">
              <summary>{{ nodeNames.get(item.nodeId) ?? item.nodeId }} · {{ item.validation.ok ? '通过' : '失败' }}</summary>
              <pre v-if="!item.validation.ok" role="alert">{{ item.validation.stderr || item.validation.stdout }}</pre>
              <pre>{{ item.diff }}</pre>
              <details><summary>完整候选配置（含资源片段）</summary><pre>{{ item.config }}</pre></details>
            </details>
          </section>
          <section class="source-policy-preview full-width" aria-labelledby="sourcePolicyPreviewTitle">
            <div class="source-policy-section-head"><div><h3 id="sourcePolicyPreviewTitle">{{ planTitle }}</h3><small>Agent 节点的系统规则随应用同步。草稿示意的自动分配结果以正式预检为准。<span v-if="previewPending">正在生成…</span></small></div><select v-if="plans.length > 1" v-model.number="selectedPlanIndex" aria-label="选择节点"><option v-for="(plan, index) in plans" :key="plan.nodeId" :value="index">{{ plan.nodeName }}</option></select></div>
            <div v-if="selectedPlan" class="source-policy-plan">
              <div class="source-policy-plan-status"><strong>{{ nodeNames.get(selectedPlan.nodeId) ?? selectedPlan.nodeId }}</strong><span>{{ managementLabels[selectedPlan.management] }}</span><span>{{ selectedPlan.rules }} 条系统规则</span></div>
              <p v-if="selectedPlan.warning && !submitted" class="form-error" role="alert">{{ selectedPlan.warning }}</p>
              <div v-if="!confirmedPlan && selectedPlan.management !== 'agent'" class="protocol-help">
                <p v-if="expired">库存已变化，计划失效。请重新核对已保存配置。</p>
                <p v-else>提交后请主动核对手工规则任务。已应用且没有待办的节点可读取已生效计划。</p>
                <button v-if="canReadPlan" type="button" class="secondary-button" @click="readSavedPlan()">读取已生效计划</button>
              </div>
              <SourcePolicyPlanDetails :plan="confirmedPlan" :bird-config="selectedPlan.birdConfig" @copy="copyPlanText" />
            </div>
            <p v-else class="empty-cell">填写映射集后生成各节点的下发预览。</p>
          </section>
        </template>
        <template v-else>
          <section class="source-policy-preview">
            <p class="protocol-help">BIRD 配置已删除。</p>
            <p v-if="hasAgent" class="protocol-help">Agent 节点已同步清理系统规则，无需手工执行清理脚本。</p>
            <ul class="source-retired">
              <li v-for="plan in plans" :key="plan.nodeId">
                <strong>{{ nodeNames.get(plan.nodeId) ?? plan.nodeId }}</strong> · {{ managementLabels[plan.management] }}
                <span v-if="plan.management !== 'agent'"> · 请核对手工清理和持久化配置</span>
              </li>
            </ul>
          </section>
        </template>
      </div>
      <div v-if="!deleted" class="dialog-actions form-footer"><button v-if="editing" class="text-danger-button" type="button" :disabled="pending || !contextReady || conflict" @click="remove">删除映射集</button><span class="protocol-save-hint">{{ pending ? '正在预检并应用' : contextPending ? '正在读取版本' : conflict ? '库存已变化，请在上方对比恢复草稿' : previewPending ? '正在生成预览' : reviewed?.valid ? '当前草稿预检通过' : '先预检查看变更，再确认应用' }}</span><button class="secondary-button" type="button" :disabled="pending" @click="close">关闭</button><button v-if="reviewed?.valid" class="secondary-button" type="button" :disabled="pending || previewPending || conflict" @click="refreshPreview(true)">重新预检</button><button class="primary-button" type="submit" :disabled="submitBlocked">{{ pending ? '正在应用…' : previewPhase === 'request' ? '预览中…' : reviewed?.valid ? '确认应用' : '预检并查看变更' }}</button></div>
      <div v-else class="dialog-actions form-footer"><button class="primary-button" type="button" @click="close">完成</button></div>
    </form>
  </dialog>
</template>

<style scoped>
.source-policy-manual { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 12px; margin-bottom: 14px; border: 1px solid var(--line); background: var(--surface-soft); border-radius: 8px; }
.source-policy-manual p { flex: 1 1 240px; margin: 0; line-height: 1.5; color: var(--amber); font-size: 13px; }
.source-retired { padding-inline-start: 20px; line-height: 1.8; overflow-wrap: anywhere; }
.source-policy-plan-status { font-size: 12px; flex-wrap: wrap; }
.source-policy-intro { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: center; justify-content: space-between; }
.source-policy-conflict-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
.source-policy-comparison details, #sourcePolicyPreflight details { margin: 12px 0; }
.source-policy-content pre { max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; }
.source-policy-editor-dialog .source-policy-group-head { display: grid; align-items: start; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.source-policy-editor-dialog .source-policy-group-head .field { min-width: 0; }
.source-policy-group-head .text-danger-button { grid-column: 1 / -1; justify-self: end; }
.source-policy-groups, .source-policy-internal { margin-top: 0; }
.source-policy-intro { margin-bottom: 12px; }
.source-policy-source-list .source-policy-source-row input { font: 13px var(--font-mono); }
.source-policy-section-head small, .source-policy-internal .toggle-row small { font-size: 12px; line-height: 1.55; }
@media (max-width: 700px) {
 .source-policy-editor-dialog .dialog-grid, .source-policy-editor-dialog .source-policy-group-head { grid-template-columns: minmax(0, 1fr); }
 .source-policy-editor-dialog .source-policy-section-head { flex-wrap: wrap; }

}
</style>
