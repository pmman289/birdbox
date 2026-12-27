<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { loadPolicyEditor } from "../app/workspace-loaders";
import FormHeader from "../shared/FormHeader.vue";
import ConfigDiff from "../shared/ConfigDiff.vue";
import SessionChangeList from "./SessionChangeList.vue";
import { sessionChanges } from "./session-changes";
import { indexPolicyReferences } from "@birdbox/contracts/define-references";
import UiIcon from "../shared/UiIcon.vue";
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";

import type {
  AddressFamily,
  PolicyFunction,
} from "@birdbox/contracts/inventory";
import type {
  ChangeEvent,
  DashboardResponse,
  SessionEditorContext,
  SessionApplyResponse,
  SessionDeleteResponse,
  SessionPreviewResponse,
} from "@birdbox/contracts/api";
import type { BgpSession } from "@birdbox/contracts/inventory";

import { editorSessionSnapshot } from "../dashboard/session-control-state";
import {
  adoptDashboardSnapshot, loadDashboard, readDashboardSnapshot,
  refreshDashboardRuntime, setDashboardSnapshot, updateDashboardEvents, useDashboardStore,
} from "../dashboard/dashboard-store";
import NullableNumberInput from "../shared/NullableNumberInput.vue";
import OptionalTextInput from "../shared/OptionalTextInput.vue";
import ProtocolWorkflow from "../shared/ProtocolWorkflow.vue";
import { useEditorNavigation } from "./use-editor-navigation";
import { api, ApiError } from "../shared/api-client";
import { matchingSession, text } from "../shared/receipt-shapes";
import { needsReconciliation, readCommittedState } from "../shared/reconcile-write";
import { dispatchToast } from "../shared/events";
import BgpOptionsEditor from "./BgpOptionsEditor.vue";
import AddressFamilyTabs from "./AddressFamilyTabs.vue";
import { insertFunction } from "./channel-policy";
import ChannelEditor from "./ChannelEditor.vue";
import PolicyActionDialog from "./PolicyActionDialog.vue";
import { firstInvalidControl, policyControl, revealSessionField, sessionControl } from "./session-fields";
import { fieldForMessage, firstSessionProblem } from "./session-validation";
import { credentialSafeSummary, SECRET_PLACEHOLDER } from "@birdbox/contracts/credential-fields";
import { useSessionStore } from "./session-store";
import { extractBgpProtocolConfig } from "./session-config";
import { matchesEditorContext, peerDescription, sameEndpoint, sameSession, sessionSource, type SessionSource } from "./session-context";

interface SessionErrorData {
  config?: string;
  sessionConfig?: string;
  events?: ChangeEvent[];
}

const props = withDefaults(defineProps<{ active?: boolean; targetHidden?: boolean }>(), { active: true });
const emit = defineEmits<{ locate: [] }>();
const families: AddressFamily[] = ["ipv4", "ipv6"];
const { dashboard, loading: dashboardLoading, loadGeneration, inventoryChanged } = useDashboardStore();
const {
  draft,
  savedSource,
  currentSource,
  dirty,
  remoteChanged,
  previewPending,
  applyPending,
  setPreviewConfig,
  contextKey,
  lastPreviewSignature,
  lastPreviewFailureSignature,
  draftSignature,
  resetDraft,
  rebaseDraft,
  sessionPayload,
} = useSessionStore();
const form = ref<HTMLFormElement | null>(null);
const activeFamily = ref<AddressFamily>("ipv4");
const previewController = ref<AbortController | null>(null);
const applyDialog = ref<HTMLDialogElement | null>(null);
const policyActionDialog = ref<InstanceType<typeof PolicyActionDialog> | null>(null);
const policyActionContext = ref<{ family: AddressFamily; direction: "import" | "export" } | null>(null);
const addingDefine = shallowRef<{
  view: Awaited<ReturnType<typeof loadPolicyEditor>>["default"];
  target: { family: AddressFamily; nodeId: string };
}>();
function focusPolicy(family?: AddressFamily, direction = "export") {
  if (form.value) return revealSessionField(policyControl(form.value, family, direction), activeFamily);
}
defineExpose({ addingDefine, focusPolicy });
const errorMessage = ref("");
const errorField = ref<string | null>(null);
const inventoryRevision = ref<number | null>(null);
const contextPending = ref(false);
const stateConflict = ref(false);
const comparison = shallowRef<{ snapshot: DashboardResponse; source: SessionSource; generation: number } | null>(null);
const reviewedPreview = ref<SessionPreviewResponse | null>(null);
const lifetime = new AbortController();
let contextGeneration = 0;
let contextRequest: AbortController | null = null;
let autoPreviewTimer: number | null = null;
let autoPreviewQueued = false;
let previewTask: Promise<boolean> | null = null;

const node = computed(() => dashboard.value?.node ?? null);
const peer = computed(() => savedSource.value?.peer ?? null);
const existingSession = computed(() => savedSource.value?.session ?? null);
const reapply = computed(() => !!existingSession.value && !dirty.value);
const checkingReceipt = ref(false);
const unavailable = computed(() => !node.value || !peer.value || !draft.value);
const unavailableTitle = computed(() => !node.value ? "尚未选择受管节点" : "请选择或创建 eBGP 远端");
const pairLocal = computed(() => draft.value
  ? `${draft.value.localAddress || "自动选择"} · ${draft.value.localAsn ? `AS${draft.value.localAsn}` : "ASN 未设置"}`
  : "-");
const pairRemote = computed(() => peer.value ? peerDescription(peer.value) : "-");
const hasConflict = computed(() => !!contextKey.value && (stateConflict.value || remoteChanged.value || inventoryChanged.value));
const currentPreview = computed(() => !hasConflict.value && !contextPending.value && inventoryRevision.value !== null
  && reviewedPreview.value?.inventoryRevision === inventoryRevision.value && lastPreviewSignature.value === currentPayloadSignature()
  ? reviewedPreview.value : null);
const changeList = computed(() => currentPreview.value && dashboard.value
  ? sessionChanges(existingSession.value, currentPreview.value.session, dashboard.value.inventory) : null);
const textChanged = computed(() => !!currentPreview.value?.diff && currentPreview.value.diff !== "无配置变化");
const workflowSteps = computed(() => [
  { id: "basics", title: "基础连接", detail: "确认地址与 ASN" },
  { id: "channels", title: "路由策略", detail: families.filter(family => draft.value?.channels[family].enabled).map(family => family === "ipv4" ? "IPv4" : "IPv6").join(" / ") || "尚未启用通道" },
  { id: "review", title: "预检与应用", detail: currentPreview.value ? "当前草稿已通过预检" : "检查变更后确认应用" },
]);
const { currentSection, focusWorkflowStep } = useEditorNavigation(form);
function comparisonSummary(value: BgpSession | typeof draft.value) {
  if (!value) return "会话尚未配置";
  const { protocolName, enabled, localAddress, localAsn, localPort, channels, bgp } = value;
  return credentialSafeSummary({ protocolName, enabled, localAddress, localAsn, localPort, channels, bgp });
}

function readEditorContext(nodeId: string, peerId: string, previewId?: string, signal = lifetime.signal) {
  const params = new URLSearchParams({ nodeId, peerId });
  if (previewId) params.set("previewId", previewId);
  return api<SessionEditorContext>(`/api/sessions/editor-context?${params}`, { signal });
}

async function loadEditorContext(compare = false): Promise<void> {
  const key = contextKey.value, nodeId = node.value?.id, peerId = peer.value?.id;
  if (!props.active || !key || !nodeId || !peerId || lifetime.signal.aborted) return;
  if (!compare && hasConflict.value) return;
  contextRequest?.abort();
  const controller = new AbortController();
  contextRequest = controller;
  const request = ++contextGeneration;
  const generation = loadGeneration.value;
  comparison.value = null;
  inventoryRevision.value = null;
  contextPending.value = true;
  try {
    // A comparison must not change the selected peer, discard the original
    // session or publish a newer revision before the operator accepts it.
    const snapshot = compare ? await readDashboardSnapshot(nodeId, peerId, controller.signal) : dashboard.value;
    if (controller.signal.aborted) return;
    const source = sessionSource(snapshot);
    if (!snapshot || !source || source.peer.id !== peerId || source.peer.nodeId !== nodeId) {
      stateConflict.value = true;
      await presentError("该 Peer 已移除或不再属于当前节点。请先核对远端和节点，草稿已保留。", false);
      return;
    }
    const result = await readEditorContext(nodeId, peerId, undefined, controller.signal);
    if (controller.signal.aborted || request !== contextGeneration || key !== contextKey.value) return;
    if (!matchesEditorContext(source, result) || (!compare && remoteChanged.value)) {
      stateConflict.value = true;
      await presentError("库存版本、远端或会话已变化，请重新加载最新版本并对比。", false);
      return;
    }
    if (compare) comparison.value = { snapshot, source, generation };
    else inventoryRevision.value = result.inventoryRevision;
    clearError();
  } catch (error) {
    if (request !== contextGeneration || controller.signal.aborted) return;
    if (error instanceof ApiError && [400, 404, 409].includes(error.status)) stateConflict.value = true;
    await presentError(error instanceof Error ? error.message : "读取编辑版本失败", false);
  } finally {
    if (request === contextGeneration) { contextRequest = null; contextPending.value = false; if (!compare) scheduleAutoPreview(0, true); }
  }
}

function resolveConflict(keep: boolean): void {
  const latest = comparison.value;
  if (!latest || contextPending.value || applyPending.value) return;
  comparison.value = null;
  if (!adoptDashboardSnapshot(latest.snapshot, latest.generation)) {
    void presentError("对比期间库存已刷新，请重新加载最新版本并对比。", false);
    return;
  }
  const credentials = draft.value?.bgp;
  if (keep && credentials && (!latest.source.session || credentials.authentication !== latest.source.session.bgp.authentication)) {
    if (credentials.password === SECRET_PLACEHOLDER) credentials.password = null;
    if (credentials.aoKeys === SECRET_PLACEHOLDER) credentials.aoKeys = "";
  }
  if (keep) rebaseDraft(); else resetDraft();
  inventoryRevision.value = latest.source.inventoryRevision;
  stateConflict.value = false; reviewedPreview.value = null;
  clearError(); scheduleAutoPreview(0, true);
}

function visibleDefines(family: AddressFamily) {
  return dashboard.value?.cidrDefines[family] ?? [];
}

function clearError(): void {
  errorMessage.value = "";
  errorField.value = null;
}

async function presentError(message: string, focus = true, field = fieldForMessage(message), family?: AddressFamily): Promise<void> {
  errorMessage.value = message;
  errorField.value = field;
  if (!focus || !field || !form.value) return;
  await revealSessionField(sessionControl(form.value, field, family), activeFamily);
}

function validateDraft(report: boolean): boolean {
  if (!props.active || !form.value || !draft.value || !peer.value) return false;
  const invalid = firstInvalidControl(form.value);
  if (invalid) {
    if (report) {
      errorMessage.value = invalid.validationMessage || "请检查表单输入";
      errorField.value = invalid.closest<HTMLElement>("[data-field]")?.dataset.field ?? null;
      void revealSessionField(invalid, activeFamily);
    }
    return false;
  }
  const problem = firstSessionProblem(draft.value, peer.value);
  if (problem && report) void presentError(problem.message, true, problem.field, problem.family);
  if (!problem && report) clearError();
  return !problem;
}

function updateDashboardPreview(
  config: string | undefined,
  events: ChangeEvent[] | undefined,
  protocolName = draft.value?.protocolName,
  sessionConfig?: string,
): void {
  if (!dashboard.value || (!config && !events && sessionConfig === undefined)) return;
  const selectedConfig = sessionConfig ?? (config ? extractBgpProtocolConfig(config, protocolName) : null);
  if (config || sessionConfig !== undefined) setPreviewConfig(selectedConfig, contextKey.value);
  // A preview belongs to the draft; dashboard.config remains the saved config
  // so invalidating the draft cannot expose an older preview as active config.
  if (events) updateDashboardEvents(events);
}

function currentPayloadSignature(): string | null {
  try {
    const payload = sessionPayload();
    return payload ? JSON.stringify(payload) : null;
  } catch {
    return null;
  }
}

function refreshRuntime(): void {
  const key = contextKey.value;
  void refreshDashboardRuntime().catch((error: unknown) => {
    if (key !== contextKey.value || lifetime.signal.aborted || (error instanceof ApiError && error.status === 401)) return;
    const reason = error instanceof Error ? error.message : "请稍后刷新";
    dispatchToast("已保存会话，运行状态刷新失败。" + reason, "error");
  });
}

async function reconcileAppliedSession(
  reviewed: SessionPreviewResponse,
  nodeId: string,
  peerId: string,
): Promise<boolean> {
  const current = () => !lifetime.signal.aborted && node.value?.id === nodeId && peer.value?.id === peerId;
  const saved = await readCommittedState(
    reviewed.inventoryRevision, lifetime.signal,
    signal => readEditorContext(nodeId, peerId, reviewed.previewId, signal),
    result => current() ? result.matchesPreview : null,
  );
  if (!current() || !dashboard.value || !saved?.session) return false;
  const previous = reviewed.inventoryRevision;
  const currentDashboard = dashboard.value;
  if (previous === null || saved.inventoryRevision !== previous + 1 || !peer.value
    || (saved.peer !== undefined && (!saved.peer || !sameEndpoint(saved.peer, peer.value)))
    || saved.session.nodeId !== nodeId || saved.session.peerId !== peerId) return false;
  const alreadyRefreshed = currentSource.value && matchesEditorContext(currentSource.value, saved);
  if (!alreadyRefreshed && (currentDashboard.inventoryRevision !== previous || remoteChanged.value)) return false;
  const next = editorSessionSnapshot(currentDashboard, peerId, saved.session);
  setDashboardSnapshot({ ...next, inventoryRevision: saved.inventoryRevision });
  inventoryRevision.value = saved.inventoryRevision;
  resetDraft();
  stateConflict.value = false;
  refreshRuntime();
  return true;
}

async function preview(silent = false): Promise<boolean> {
  // Explicit actions must wait for an in-flight background check instead of
  // losing the user's Apply click when a debounce fires at the same time.
  if (previewTask) return previewTask;
  const task = performPreview(silent);
  previewTask = task;
  try { return await task; }
  finally { if (previewTask === task) previewTask = null; }
}

async function performPreview(silent = false): Promise<boolean> {
  if (previewPending.value) {
    autoPreviewQueued = true;
    return false;
  }
  if (applyPending.value || contextPending.value || hasConflict.value || inventoryRevision.value === null || !validateDraft(!silent)) return false;
  let payload;
  try {
    payload = sessionPayload();
  } catch (error) {
    if (!silent) await presentError(error instanceof Error ? error.message : "会话参数不完整");
    return false;
  }
  if (!payload) return false;
  const revision = inventoryRevision.value;
  const signature = JSON.stringify(payload);
  reviewedPreview.value = null;
  previewController.value?.abort();
  const controller = new AbortController();
  previewController.value = controller;
  previewPending.value = true;
  if (!silent) clearError();
  try {
    const result = await api<SessionPreviewResponse>("/api/sessions/preview", {
      method: "POST",
      headers: { "x-birdbox-preview-trigger": silent ? "auto" : "manual" },
      body: JSON.stringify({ ...payload, inventoryRevision: revision }),
      signal: controller.signal,
      mutationWait: false,
    });
    if (controller.signal.aborted || previewController.value !== controller || hasConflict.value || revision !== inventoryRevision.value) return false;
    if (signature !== currentPayloadSignature()) {
      autoPreviewQueued = true;
      return false;
    }
    if (result.valid !== true || result.validation?.ok !== true) {
      throw new Error(result.validation?.stderr || result.validation?.stdout || "节点预检未通过");
    }
    if (!text(result.previewId) || !text(result.candidateHash) || result.inventoryRevision !== inventoryRevision.value ||
      !matchingSession(result.session, payload) || typeof result.diff !== "string" || typeof result.config !== "string"
      || typeof result.sessionConfig !== "string" || !Array.isArray(result.events)) {
      throw new Error("未取得当前会话的完整预检结果，请重新预检。");
    }
    updateDashboardPreview(result.config, result.events, result.session.protocolName, result.sessionConfig);
    lastPreviewSignature.value = signature;
    reviewedPreview.value = result;
    lastPreviewFailureSignature.value = null;
    return true;
  } catch (error) {
    if (controller.signal.aborted || hasConflict.value || revision !== inventoryRevision.value) return false;
    if (signature !== currentPayloadSignature()) {
      autoPreviewQueued = true;
      return false;
    }
    const data = error instanceof ApiError ? error.data as SessionErrorData : undefined;
    if (error instanceof ApiError && error.code === "STATE_CONFLICT") stateConflict.value = true;
    updateDashboardPreview(data?.config, data?.events, draft.value?.protocolName, data?.sessionConfig);
    lastPreviewFailureSignature.value = signature;
    await presentError(error instanceof Error ? error.message : "配置预检失败", !silent);
    return false;
  } finally {
    if (previewController.value === controller) {
      previewController.value = null;
      previewPending.value = false;
      if (autoPreviewQueued) {
        autoPreviewQueued = false;
        scheduleAutoPreview(0);
      }
    }
  }
}

function scheduleAutoPreview(delay = 500, force = false): void {
  if (autoPreviewTimer !== null) window.clearTimeout(autoPreviewTimer);
  if (!props.active || !contextKey.value || lifetime.signal.aborted) return;
  autoPreviewTimer = window.setTimeout(() => {
    autoPreviewTimer = null;
    const signature = currentPayloadSignature();
    if (!signature || (!force && (signature === lastPreviewSignature.value || signature === lastPreviewFailureSignature.value))) return;
    if (dashboardLoading.value || applyPending.value || !validateDraft(false)) return;
    void preview(true);
  }, delay);
}

async function openApplyDialog(): Promise<void> {
  if (hasConflict.value) {
    void presentError("服务端会话已变化，请先对比最新配置并确认保留或重新加载草稿。", false);
    return;
  }
  if (contextPending.value || inventoryRevision.value === null || !validateDraft(true)) return;
  if (autoPreviewTimer !== null) { window.clearTimeout(autoPreviewTimer); autoPreviewTimer = null; }
  const key = contextKey.value;
  const signature = currentPayloadSignature();
  if (!currentPreview.value?.valid) {
    const joinedBackgroundCheck = previewTask !== null;
    await preview(false);
    // A draft edit or refresh may invalidate the background result. Complete
    // one explicit check of the current candidate, with visible errors.
    if (joinedBackgroundCheck && key === contextKey.value && signature === currentPayloadSignature() && !currentPreview.value?.valid && !hasConflict.value) await preview(false);
  }
  if (props.active && key === contextKey.value && signature === currentPayloadSignature() && currentPreview.value?.valid && !hasConflict.value) showDialog(applyDialog.value);
}

function reloadSavedSession(): void {
  if (hasConflict.value || contextPending.value || applyPending.value) return;
  if (dirty.value && !window.confirm("重新加载将放弃当前 eBGP 草稿，是否继续？")) return;
  resetDraft(); clearError(); reviewedPreview.value = null; void loadEditorContext();
}

function closeApplyDialog(): void {
  if (!applyPending.value) closeDialog(applyDialog.value);
}

async function applySession(): Promise<void> {
  if (applyPending.value || contextPending.value || hasConflict.value || !validateDraft(true)) return;
  const reviewed = currentPreview.value;
  if (!reviewed?.valid) { closeApplyDialog(); await preview(false); return; }
  if (!node.value || !peer.value) return;
  previewController.value?.abort();
  closeDialog(applyDialog.value);
  applyPending.value = true;
  clearError();
  const nodeId = node.value.id;
  const peerId = peer.value.id;
  try {
    const result = await api<SessionApplyResponse>("/api/sessions/apply", { method: "POST", body: JSON.stringify({ ...reviewed.session, mode: "apply", inventoryRevision: reviewed.inventoryRevision, previewId: reviewed.previewId, candidateHash: reviewed.candidateHash }) });
    if (!dashboard.value || nodeId !== node.value?.id || peerId !== peer.value?.id) return;
    if (remoteChanged.value || dashboard.value.inventoryRevision !== reviewed.inventoryRevision
      || result.session.nodeId !== nodeId || result.session.peerId !== peerId) {
      stateConflict.value = true;
      dispatchToast("会话已应用，库存已刷新，请核对最新版本。");
      return;
    }
    setDashboardSnapshot(editorSessionSnapshot(dashboard.value, peerId, result.session, result));
    resetDraft(false);
    reviewedPreview.value = null;
    await loadEditorContext();
    dispatchToast(result.enabled === false
      ? "会话已停用"
      : result.established ? "BGP 会话已建立" : "配置已应用，正在等待远端 Peer", result.enabled === false || result.established ? "success" : "");
    refreshRuntime();
  } catch (error) {
    if (lifetime.signal.aborted || nodeId !== node.value?.id || peerId !== peer.value?.id
      || (error instanceof ApiError && error.status === 401)) return;
    reviewedPreview.value = null;
    if (error instanceof ApiError && (error.unknownOutcome || error.committed)) {
      checkingReceipt.value = true;
      if (await reconcileAppliedSession(reviewed, nodeId, peerId)) {
        const result = "会话变更已生效，已核对保存的配置 · 修订号 " + inventoryRevision.value;
        dispatchToast(error.committed ? result + "。" + error.message : result, error.committed ? "" : "success");
      } else if (!lifetime.signal.aborted && nodeId === node.value?.id && peerId === peer.value?.id) {
        stateConflict.value = true;
        await presentError(error.committed ? error.message : "暂时无法确认会话变更结果，请加载最新版本并对比", false);
      }
      return;
    }
    if (error instanceof ApiError && error.code === "STATE_CONFLICT") stateConflict.value = true;
    let reason = error instanceof Error ? error.message : "应用会话失败";
    try {
      if (!stateConflict.value) await loadDashboard(nodeId, peerId);
    } catch (refreshError) {
      reason += "。刷新当前配置失败，请稍后重试";
      if (refreshError instanceof Error) reason += "（" + refreshError.message + "）";
    }
    if (nodeId === node.value?.id && peerId === peer.value?.id) await presentError(reason);
  } finally {
    checkingReceipt.value = false;
    applyPending.value = false;
  }
}

async function removeSession(): Promise<void> {
  const revision = inventoryRevision.value;
  if (!existingSession.value || !node.value || !peer.value || applyPending.value ||
    hasConflict.value || contextPending.value || revision === null) return;
  const { protocolName, id } = existingSession.value;
  const nodeId = node.value.id;
  const peerId = peer.value.id;
  const current = () => !lifetime.signal.aborted && node.value?.id === nodeId && peer.value?.id === peerId;
  const note = dirty.value ? "未应用的会话修改也将被丢弃。" : "";
  const inventory = dashboard.value!.inventory;
  const references = indexPolicyReferences(inventory);
  const policies = (["defines", "functions", "filters"] as const).flatMap(kind => inventory[kind]
    .filter(item => references(item, kind).some(ref => ref.kind === "sessions" && ref.id === id))
    .map(item => item.name));
  const others = inventory.sessions.filter(item => item.nodeId === nodeId && item.id !== id);
  const message = [
    `从 ${node.value.name} 移除会话 ${protocolName}？只删除当前会话配置。`,
    `保留 Peer ${peer.value.name}，以及同节点的其他 ${others.length} 条会话和其他协议。`,
    policies.length ? `保留共享策略资源 ${policies.join("、")}。` : "保留共享策略资源。",
    note,
  ].filter(Boolean).join("\n");
  if (!window.confirm(message)) return;
  applyPending.value = true;
  previewController.value?.abort();
  clearError();
  reviewedPreview.value = null;
  try {
    let warning = "";
    let committedRevision: number | null = null;
    try {
      const deleted = await api<SessionDeleteResponse>(`/api/sessions/${encodeURIComponent(id)}`, {
        method: "DELETE", body: JSON.stringify({ inventoryRevision: revision }),
      });
      committedRevision = deleted.inventoryRevision ?? null;
    } catch (error) {
      if (!current()) return;
      if (!needsReconciliation(error)) {
        if (error instanceof ApiError && error.code === "STATE_CONFLICT") stateConflict.value = true;
        await presentError(error instanceof Error ? error.message : "移除会话失败");
        return;
      }
      checkingReceipt.value = true;
      const saved = await readCommittedState(revision, lifetime.signal,
        signal => readEditorContext(nodeId, peerId, undefined, signal),
        result => current() ? result.session === null : null);
      if (!saved) {
        if (!current()) return;
        stateConflict.value = true;
        await presentError("暂时无法确认移除结果，请加载最新版本并对比。", false);
        return;
      }
      committedRevision = saved.inventoryRevision;
      if (error.committed) warning = error.message;
    }
    if (!current() || !dashboard.value) return;
    // Commit and subsequent refresh have independent failure modes. Do not
    // offer a second deletion when only the read after a successful write failed.
    inventoryRevision.value = null;
    const confirmed = committedRevision === revision + 1 && dashboard.value.inventoryRevision === revision && !remoteChanged.value;
    setDashboardSnapshot(editorSessionSnapshot({
      ...dashboard.value, config: "", inventoryRevision: confirmed ? committedRevision : dashboard.value.inventoryRevision,
    }, peerId, null));
    resetDraft();
    dispatchToast(warning || (checkingReceipt.value ? "会话已移除，已核对修订号 " + committedRevision : "会话已移除"), warning ? "" : "success");
    try {
      await loadDashboard(nodeId, peerId);
      if (current()) await loadEditorContext();
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof Error ? error.message : "请稍后刷新";
      dispatchToast("会话已移除，读取最新配置失败。" + reason, "error");
    }
  } finally {
    checkingReceipt.value = false;
    applyPending.value = false;
  }
}

function openPolicyAction(family: AddressFamily, direction: "import" | "export"): void {
  policyActionContext.value = { family, direction };
  policyActionDialog.value?.open(family, direction);
}

function openPeerResources(): void {
  window.dispatchEvent(new CustomEvent("birdbox:workspace-resource-open", { detail: { target: "peers" } }));
}

async function createDefine(family: AddressFamily) {
  const key = contextKey.value;
  const nodeId = peer.value?.nodeId;
  if (!key || !nodeId || addingDefine.value || applyPending.value) return;
  try {
    const view = (await loadPolicyEditor()).default;
    if (!lifetime.signal.aborted && props.active && key === contextKey.value && !addingDefine.value
      && !applyPending.value && !document.querySelector("dialog[open]")) {
      addingDefine.value = { view, target: { nodeId, family } };
    }
  } catch {
    dispatchToast("无法加载 Define 编辑器，请重试。会话草稿已保留。", "error");
  }
}

async function defineCreated(id: string, revision: number | null) {
  const inline = addingDefine.value, original = savedSource.value;
  const previous = inventoryRevision.value, key = contextKey.value, generation = loadGeneration.value;
  if (!inline || !original || !key) return;
  const { nodeId, family } = inline.target;
  const request = ++contextGeneration;
  contextPending.value = true;
  inventoryRevision.value = null;
  previewController.value?.abort();
  reviewedPreview.value = null;
  lastPreviewSignature.value = lastPreviewFailureSignature.value = null;
  setPreviewConfig(null);
  try {
    // Only our own contiguous write can advance the baseline of an unsaved
    // session. Independent edits always go through the comparison dialog.
    const snapshot = await readDashboardSnapshot(nodeId, original.peer.id, lifetime.signal);
    if (request !== contextGeneration || key !== contextKey.value) return;
    const latest = sessionSource(snapshot);
    const added = snapshot.cidrDefines[family].find(item => item.id === id);
    if (previous === null || revision !== previous + 1 || !added || !latest
      || latest.inventoryRevision !== revision || !sameSession(original, latest) || hasConflict.value
      || !adoptDashboardSnapshot(snapshot, generation)) throw new Error();
    rebaseDraft();
    clearError();
    inventoryRevision.value = revision;
    dispatchToast(`已添加 ${added.name}。请手动选择 Define 并重新预检会话。`, "success");
    const select = form.value && sessionControl(form.value, "exportDefineId", family);
    select?.focus({ preventScroll: true });
  } catch {
    if (request !== contextGeneration) return;
    stateConflict.value = true;
    dispatchToast("Define 已提交。请加载最新版本并对比，原会话草稿已保留。", "error");
  } finally {
    if (request === contextGeneration) contextPending.value = false;
  }
}

function insertPolicyFunction(resource: PolicyFunction, revision: number | null): void {
  if (!draft.value || !policyActionContext.value) return;
  const { family, direction } = policyActionContext.value;
  const channel = draft.value.channels[family];
  const policyKey = direction === "import" ? "importPolicy" : "exportPolicy";
  channel[policyKey] = insertFunction(channel[policyKey], resource.id);
  // The inline function commit is the only non-session edit we can adopt
  // directly. It must be our own contiguous revision with an unchanged peer.
  if (inventoryRevision.value !== null && revision === inventoryRevision.value + 1
    && savedSource.value && currentSource.value?.inventoryRevision === revision
    && sameSession(savedSource.value, currentSource.value)) {
    rebaseDraft();
    inventoryRevision.value = revision;
  } else stateConflict.value = true;
  policyActionContext.value = null;
}

watch(draftSignature, () => {
  reviewedPreview.value = null;
  lastPreviewSignature.value = null;
  clearError();
  setPreviewConfig(null);
  lastPreviewFailureSignature.value = null;
  scheduleAutoPreview();
});

watch(hasConflict, blocked => {
  // A clean, hidden editor will adopt the latest dashboard when reopened.
  // An edited or disputed session must retain its original comparison point.
  if (!blocked || (!props.active && !dirty.value && !stateConflict.value && !applyPending.value)) return;
  stateConflict.value = true;
  inventoryRevision.value = null;
  reviewedPreview.value = null;
  lastPreviewSignature.value = null;
  lastPreviewFailureSignature.value = null;
  previewController.value?.abort();
  setPreviewConfig(null);
  closeDialog(applyDialog.value);
});

// A newly selected Peer starts with an already initialized draft signature. Force
// one preview so a new session gets a visible block before it is saved.
watch([contextKey, () => props.active], ([key], [previousKey]) => {
  contextGeneration++;
  contextRequest?.abort();
  contextRequest = null;
  contextPending.value = false;
  inventoryRevision.value = null;
  // A round trip through read-only audit must not clear a disputed result.
  if (key !== previousKey) stateConflict.value = false;
  comparison.value = null;
  policyActionContext.value = null;
  if (props.active && !dirty.value && !stateConflict.value) resetDraft();
  reviewedPreview.value = null;
  if (autoPreviewTimer !== null) window.clearTimeout(autoPreviewTimer);
  autoPreviewTimer = null;
  previewController.value?.abort();
  previewController.value = null; previewPending.value = false;
  previewTask = null;
  autoPreviewQueued = false; clearError(); closeDialog(applyDialog.value);
  void loadEditorContext();
}, { immediate: true });

function protectUnload(event: BeforeUnloadEvent): void {
  if (dirty.value || applyPending.value) { event.preventDefault(); event.returnValue = ""; }
}
window.addEventListener("beforeunload", protectUnload);

onBeforeUnmount(() => {
  lifetime.abort();
  contextRequest?.abort();
  contextGeneration++;
  window.removeEventListener("beforeunload", protectUnload);
  if (autoPreviewTimer !== null) window.clearTimeout(autoPreviewTimer);
  autoPreviewQueued = false;
  previewController.value?.abort();
});
</script>

<template>
  <section class="session-section" aria-labelledby="sessionTitle">
    <div class="section-heading compact">
      <h2 id="sessionTitle"><UiIcon name="edit" :size="19" />会话配置</h2>
      <span v-if="draft" class="compatibility-badge" :class="{ saved: existingSession && !dirty }" role="status" data-testid="session-draft-state">
        {{ dirty ? "有未应用修改" : existingSession ? "已保存配置" : "尚未配置" }}
      </span>
    </div>
    <div v-if="draft && node && peer" class="session-target">
      <span>{{ node.name }} · {{ peer.name }}</span>
      <code>{{ draft.protocolName || "协议名待填写" }}</code>
    </div>
    <div v-if="targetHidden" class="protocol-notice" role="status">
      当前编辑的 Peer 不在本页列表中。
      <button type="button" class="secondary-button" @click="emit('locate')">定位正在编辑的 Peer</button>
    </div>
    <div v-if="hasConflict" class="protocol-notice" role="alert">
      库存版本、远端或会话已变化。本地草稿已保留，核对后才能继续。
      <button class="secondary-button" type="button" :disabled="contextPending || dashboardLoading || applyPending" @click="loadEditorContext(true)">加载最新版本并对比</button>
    </div>
    <div v-else-if="draft && inventoryRevision === null && !contextPending" class="protocol-notice" role="alert">暂时无法读取编辑版本，草稿已保留。<button class="secondary-button" type="button" @click="loadEditorContext()">重试读取编辑版本</button></div>
    <section v-if="comparison && savedSource" class="protocol-preview session-conflict-comparison" role="region" aria-label="eBGP 冲突对比">
      <h3>最新配置与本地草稿</h3>
      <dl class="session-peer-comparison">
        <div><dt>打开时的远端 · 库存版本 {{ savedSource.inventoryRevision ?? '未知' }}</dt><dd>{{ savedSource.peer.name }} · {{ pairRemote }}</dd></div>
        <div><dt>最新远端 · 库存版本 {{ comparison.source.inventoryRevision }}</dt><dd>{{ comparison.source.peer.name }} · {{ peerDescription(comparison.source.peer) }}</dd></div>
      </dl>
      <details><summary>打开时的会话</summary><pre>{{ comparisonSummary(existingSession) }}</pre></details>
      <details><summary>服务端最新会话</summary><pre>{{ comparisonSummary(comparison.source.session) }}</pre></details>
      <details><summary>本地草稿</summary><pre>{{ comparisonSummary(draft) }}</pre></details>
      <p>认证字段不在此处展示。保留草稿会改用最新远端和库存中的策略，应用前需重新预检并确认。</p>
      <div class="form-actions">
        <button class="secondary-button" type="button" :disabled="contextPending || dashboardLoading || applyPending" @click="resolveConflict(false)">采用最新配置</button>
        <button class="secondary-button" type="button" :disabled="contextPending || dashboardLoading || applyPending" @click="resolveConflict(true)">保留草稿，重新预检</button>
      </div>
    </section>
    <div class="session-preview-overlay" role="status" aria-live="polite" aria-atomic="true" :hidden="!previewPending">
      <div class="session-preview-notice"><span class="session-preview-spinner" aria-hidden="true"></span><div><strong>正在预检会话配置</strong><span>等待节点返回检查结果</span></div></div>
    </div>

    <div v-if="unavailable" class="empty-state"><strong>{{ unavailableTitle }}</strong><button class="secondary-button" type="button" @click="openPeerResources">前往资源管理</button></div>

    <form v-else-if="draft && peer" ref="form" novalidate :aria-busy="applyPending" :inert="applyPending" @submit.prevent="preview(false)">
      <ProtocolWorkflow label="eBGP 配置步骤" :steps="workflowSteps" :current="currentSection" @select="focusWorkflowStep" />
      <section class="protocol-config-section" data-workflow-section="basics" tabindex="-1" aria-label="eBGP 基础连接">
        <div class="protocol-section-title connection-heading">
          <UiIcon name="transfer" :size="18" />
          <h3>基础连接</h3>
          <label class="compact-toggle session-enabled-row" title="关闭后不生成该会话的 BGP 配置">
            <span>启用会话</span>
            <input v-model="draft.enabled" type="checkbox"><i aria-hidden="true"></i>
          </label>
        </div>
        <p v-if="!draft.enabled" class="protocol-help">当前会话已停用，应用后不会生成此会话的 BGP 配置。</p>
        <div class="pair-summary">
          <div><span>本机</span><strong :title="pairLocal">{{ pairLocal }}</strong></div>
          <UiIcon name="forward" :size="18" />
          <div><span>远端</span><strong :title="pairRemote">{{ pairRemote }}</strong></div>
        </div>
        <div class="session-connection-fields">
          <div class="field session-connection-field" data-field="protocolName" :class="{ 'field-invalid': errorField === 'protocolName' }"><label for="protocolName">BIRD 协议名称（自动，可编辑）</label><input id="protocolName" v-model.trim="draft.protocolName" required pattern="[A-Za-z_][A-Za-z0-9_]*" maxlength="64" autocomplete="off" :aria-invalid="errorField === 'protocolName'"></div>
          <div class="field session-connection-field" data-field="localAddress" :class="{ 'field-invalid': errorField === 'localAddress' }"><label for="session-localAddress">本地地址（可选）</label><OptionalTextInput id="session-localAddress" v-model="draft.localAddress" placeholder="自动选择" autocomplete="off" :aria-invalid="errorField === 'localAddress'" /></div>
          <div class="field" data-field="localAsn" :class="{ 'field-invalid': errorField === 'localAsn' }"><label for="session-localAsn">本地 ASN</label><NullableNumberInput id="session-localAsn" v-model="draft.localAsn" min="1" max="4294967295" required :aria-invalid="errorField === 'localAsn'" /></div>
          <div class="field" data-field="localPort" :class="{ 'field-invalid': errorField === 'localPort' }"><label for="session-localPort">本地端口</label><NullableNumberInput id="session-localPort" v-model="draft.localPort" min="1" max="65535" required :aria-invalid="errorField === 'localPort'" /></div>
        </div>
      </section>

      <div class="channel-editors protocol-config-section" data-field="channels" data-workflow-section="channels" tabindex="-1" :class="{ 'field-invalid': errorField === 'channels' }">
        <div class="protocol-section-title"><UiIcon name="routes" :size="18" /><div><h3>地址族与路由策略</h3><p>IPv4 / IPv6 独立配置。导入是从远端接收，导出是向远端发布。</p></div></div>
        <AddressFamilyTabs v-model="activeFamily" id-prefix="ebgp" label="BGP Address Family" :channels="draft.channels" />
        <ChannelEditor
          v-for="family in families"
          :key="family"
          v-model="draft.channels[family]"
          :family="family"
          :peer="peer"
          :bgp="draft.bgp"
          :functions="dashboard?.functions ?? []"
          :filters="dashboard?.filters ?? []"
          :defines="visibleDefines(family)"
          id-prefix="ebgp"
          :active="activeFamily === family"
          compact-policies create-define
          @create-define="createDefine(family)"
          @open-policy-action="openPolicyAction(family, $event)"
        />
      </div>

      <div class="protocol-config-section" data-field="connectionMode"><BgpOptionsEditor v-model="draft.bgp" /></div>
      <section class="protocol-config-section" data-workflow-section="review" tabindex="-1" aria-label="eBGP 变更确认">
      <div class="protocol-section-title"><UiIcon name="shield" :size="18" /><div><h3>预检与应用</h3><p>影响节点：{{ node?.name }}。预检只检查配置，确认应用后才会部署。</p></div></div>
      <p class="auth-error session-form-error" role="alert" :hidden="!errorMessage">{{ errorMessage }}</p>
      <p v-if="currentPreview" class="protocol-help" role="status">配置预检通过 · {{ reapply ? '表单未改' : '尚未应用' }} · {{ textChanged ? '生成文本有变化' : '生成文本无变化' }}</p>
      <SessionChangeList v-if="changeList" :change="changeList" :reapply="reapply" :text-changed="textChanged" />
      <details v-if="currentPreview" class="session-change-summary"><summary>查看待应用配置差异</summary><ConfigDiff :config="currentPreview.config" :diff="currentPreview.diff || '配置无变化'" /></details>
      </section>
      <div class="protocol-action-bar" role="region" aria-label="eBGP 配置操作">
        <span v-if="checkingReceipt" class="protocol-action-state" role="status">正在核对会话结果…</span>
        <span v-else-if="errorMessage" class="protocol-action-state" role="status">请检查表单或预检结果</span>
        <span v-else class="protocol-action-state" role="status">{{ dirty ? '有待应用修改' : existingSession ? '表单未改' : '新建会话' }} · {{ currentPreview ? '预检通过' : '应用前将预检' }}</span>
        <div class="form-actions">
          <button class="secondary-button" type="submit" :disabled="previewPending || applyPending || contextPending || hasConflict || inventoryRevision === null">{{ previewPending ? "正在预检" : "预检配置" }}</button>
          <button :class="reapply ? 'secondary-button' : 'primary-button'" type="button" :disabled="previewPending || applyPending || contextPending || hasConflict || inventoryRevision === null" @click="openApplyDialog">{{ reapply ? '重新下发会话' : '应用会话变更' }}</button>
        </div>
      </div>
      <div class="form-actions protocol-maintenance-actions"><button class="secondary-button" type="button" :disabled="applyPending || contextPending || hasConflict" @click="reloadSavedSession">重新加载已保存配置</button></div>
      <button v-if="existingSession" class="text-danger-button" type="button" :disabled="applyPending || contextPending || hasConflict || inventoryRevision === null" @click="removeSession">移除当前会话</button>
    </form>
  </section>

  <dialog ref="applyDialog" class="editor-dialog form-dialog session-apply-dialog" aria-labelledby="applyDialogTitle" @cancel.prevent="closeApplyDialog">
    <form method="dialog" @submit.prevent="applySession">
      <FormHeader title-id="applyDialogTitle" title="应用节点会话配置" icon="transfer" :busy="applyPending" @close="closeApplyDialog">
        eBGP · {{ reapply ? "重新下发已保存会话" : "仅应用当前已预检草稿" }}
      </FormHeader>
      <div class="form-body">
        <div class="session-target">
          <span>{{ node?.name }} · {{ node?.id }}</span>
          <code>{{ currentPreview?.session.protocolName }}</code>
        </div>
        <div class="dialog-route"><span>{{ pairLocal }}</span><i></i><span>{{ peer?.name ?? "远端" }} · {{ pairRemote }}</span></div>
        <p class="dialog-note">本地端口 {{ currentPreview?.session.localPort }} · 仅更新 {{ node?.name }}，将合并该节点全部已启用会话。</p>
        <SessionChangeList v-if="changeList" :change="changeList" :reapply="reapply" :text-changed="textChanged" />
        <p v-if="currentPreview && !currentPreview.session.enabled" class="protocol-notice">持久停用 · 此协议将从节点配置中移除，会话参数、Peer 和共享策略均保留，可重新启用。</p>
        <details v-if="currentPreview" class="session-apply-diff"><summary>查看配置差异</summary><ConfigDiff :config="currentPreview.config" :diff="currentPreview.diff || '配置无变化'" /></details>
      </div>
      <div class="dialog-actions form-footer"><button class="secondary-button" type="button" @click="closeApplyDialog">取消</button><button class="primary-button" type="submit" :disabled="!currentPreview || applyPending">{{ reapply ? '确认重新下发' : '确认应用' }}</button></div>
    </form>
  </dialog>
  <component v-if="addingDefine" :is="addingDefine.view" :inline="addingDefine.target"
    @created="defineCreated" @dismiss="addingDefine = undefined" />
  <PolicyActionDialog ref="policyActionDialog" :local-asn="draft?.localAsn ?? null" :inventory-revision="inventoryRevision" :conflict="hasConflict"
    @conflict="stateConflict = true" @saved="insertPolicyFunction" />
</template>
