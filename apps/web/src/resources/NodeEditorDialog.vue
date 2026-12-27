<script setup lang="ts">
import { closeDialog, isDialogActive, showDialog } from "../shared/dialog-motion";
import UiIcon from "../shared/UiIcon.vue";
import FormHeader from "../shared/FormHeader.vue";
import RetirementHandoff from "../audit/RetirementHandoff.vue";
import AgentOnboardingSteps from "./AgentOnboardingSteps.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw } from "vue";

import type {
  NodeMutationRequest,
  NodeMutationResponse,
  NodeSetupScriptResponse,
  NodeTestResponse,
  ResourceDeleteResponse,
  SourcePolicyTaskList,
} from "@birdbox/contracts/api";
import type { ManagedNode, RpkiSource, SourcePolicyEgress } from "@birdbox/contracts/inventory";
import { resourceAppliesToNode, resourceExplicitlyScopesNode } from "@birdbox/contracts/resource-scope";
import { setupCommand } from "@birdbox/contracts/setup-command";

import { adoptDashboardSnapshot, loadDashboard, readDashboardSnapshot, useDashboardStore } from "../dashboard/dashboard-store";
import { usePostReadback } from "../app/use-mutations";
import { api, ApiError } from "../shared/api-client";
import { copyText } from "../shared/copy-text";
import { deploymentSummary } from "../shared/deployment";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";
import { useLatestRead } from "../shared/use-latest-read";
import InventoryConflict from "./InventoryConflict.vue";
import AgentCredentialReset from "./AgentCredentialReset.vue";
import { useInventoryReview } from "./use-inventory-review";
import { useAgentUpgrade } from "./use-agent-upgrade";
import { checkAgentTarget, nodeRuleChanges, promotionTarget, type AgentTarget } from "./node-editor-review";
import { assertTaskList } from "./source-policy-tasks";

interface NodeDraft extends NodeMutationRequest {}
type NodeSystemPreset = "linux" | "openwrt";

const emit = defineEmits<{ tasks: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const cleanupDialog = ref<HTMLDialogElement | null>(null);
const form = ref<HTMLFormElement | null>(null);
const pathSettings = ref<HTMLDetailsElement | null>(null);
const editingId = ref<string | null>(null);
const pending = ref(false);
const verified = ref(false);
const onboardingPreviewId = ref<string>();
const verificationLifetimeMs = 5 * 60_000;
let expiryTimer: number | undefined;
let expiresAt: number | null = null;

function clearVerification(): void {
  if (expiryTimer !== undefined) window.clearTimeout(expiryTimer);
  expiryTimer = undefined;
  expiresAt = null;
  verified.value = false;
  onboardingPreviewId.value = undefined;
}

function expireVerification(): void {
  if (expiresAt === null || Date.now() < expiresAt) return;
  clearVerification();
  onboardingState.value = "error";
  onboardingStatus.value = "连接测试已过期，请重新测试连接";
}
const onboardingStatus = ref("等待连接测试");
const onboardingState = ref("");
const setup = ref<Pick<NodeSetupScriptResponse, "script" | "setupScriptUrl" | "includeLine"> | null>(null);
const directSetupCommand = computed(() => {
  if (!setup.value) return "";
  return setup.value.setupScriptUrl ? setupCommand(setup.value.setupScriptUrl) : setup.value.script;
});
const onboardingAgentId = ref<string | null>(null);
const agentReview = shallowRef<(AgentTarget & { cleanupPending: boolean }) | null>(null);
const confirmedRevision = ref<number | null>(null);
const reviewStatus = ref("");
const unconfirmedRemoval = ref(false);
const removalWarning = ref<HTMLElement>();
const {
  agentStatus, agentUpgradeStatus, alreadyCurrent, reading, upgrading, waiting, resetAgentView, loadAgentStatus, upgradeAgent,
} = useAgentUpgrade(pending);
const cleanupNode = ref<ManagedNode | null>(null);
const retirementId = ref<string>();
const cleanupRules = ref("");
type CleanupStatus = "manual" | "cleared" | "pending";
const cleanupStatus = ref<CleanupStatus>("pending");
const systemPreset = ref<NodeSystemPreset>("linux");
const { dashboard, loadGeneration } = useDashboardStore();
const review = useInventoryReview(inventory => inventory.nodes);
const { conflict } = review;

const draft = reactive<NodeDraft>({
  name: "",
  transport: "agent",
  sshHost: "",
  sshPort: 22,
  sshUser: "",
  sshIdentity: "managed",
  deploymentMode: "include",
  mainConfigPath: "/etc/bird/bird.conf",
  generatedConfigPath: "/var/lib/birdbox/generated.conf",
  socketPath: "/run/bird/bird.ctl",
  routerId: "",
  igpAddress: null,
  listenPort: 179,
  directProtocol: { enabled: true, name: "birdbox_direct", ipv4: true, ipv6: true, interfaces: [] },
  kernelProtocol: { enabled: true, name: "birdbox_kernel", ipv4: true, ipv6: true, import: "none", export: "all", table: null, scanTime: 60, persist: false },
});

const editing = computed(() => editingId.value !== null);
const isSsh = computed(() => draft.transport === "ssh");
const isAgent = computed(() => draft.transport === "agent");
const legacy = computed(() => draft.deploymentMode === "legacy");
const canReinstall = computed(() => !legacy.value && (isAgent.value || (isSsh.value && draft.sshIdentity === "managed")));
const opened = ref(false);
let reviewedPost: string | null = null;
usePostReadback((path, committed) => isDialogActive(dialog.value) && reviewedPost === path && (path !== "/api/nodes" || !committed));
const confirmedAgent = computed(() => {
  const target = agentReview.value;
  const current = dashboard.value;
  if (!target || !current || confirmedRevision.value === null || confirmedRevision.value !== current.inventoryRevision
    || checkAgentTarget(target, current) !== "confirmed") return null;
  return current.inventory.nodes.find(node => node.id === target.id) ?? null;
});
const saveDisabled = computed(() => (editing.value && review.revision.value == null) || pending.value || !!conflict.value || !!agentReview.value
  || (readingTasks.value && ruleChanges.value.length > 0) || (!editing.value && !verified.value));
const globalRpkiResources = computed(() => (
  dashboard.value?.inventory.rpki.filter((resource) => resource.enabled && resource.nodeIds === null) ?? []
));
const globalSourcePolicies = computed(() => (
  dashboard.value?.inventory.sourcePolicies.filter((resource) => resource.enabled && resource.nodeIds === null) ?? []
));

// A removed mapping can still have work on its original device. Read once per
// reviewed SSH/local snapshot, independently of keystrokes and connection tests.
const manualTarget = shallowRef<{ node: ManagedNode; policies: SourcePolicyEgress[]; revision: number | null } | null>(null);
const taskProblem = ref("");
const taskPanel = ref<HTMLElement>();
const { data: taskCount, loading: readingTasks, error: taskError, refresh: readTasks, reset: clearTasks } =
  useLatestRead(async signal => {
    const target = manualTarget.value;
    if (!target) return 0;
    const list = await api<SourcePolicyTaskList>("/api/source-policy-tasks", { signal, timeoutMs: 5000 });
    assertTaskList(list, target.revision ?? 0);
    if (list.inventoryRevision !== target.revision) throw new Error("任务与节点库存版本不同");
    return list.tasks.filter(task => task.nodeId === target.node.id).length;
  });

function reviewRules(node: ManagedNode | null): void {
  clearTasks();
  taskProblem.value = "";
  manualTarget.value = null;
  if (!node || node.transport === "agent") return;
  const policies = (dashboard.value?.inventory.sourcePolicies ?? []).filter(item =>
    resourceAppliesToNode(item, node.id) && (item.enabled || node.mainConfigPath !== "/etc/bird.conf"));
  manualTarget.value = { node, policies, revision: review.revision.value };
  void readTasks();
}

const ruleChanges = computed(() => {
  const target = manualTarget.value;
  return target ? nodeRuleChanges(target.node, draft, target.policies) : [];
});
const ruleSummary = computed(() => {
  const target = manualTarget.value;
  if (!target) return "";
  const { policies } = target;
  const parts: string[] = [];
  if (policies.length) {
    const labels = policies.slice(0, 3).map(item =>
      `${item.label}（${item.nodeIds === null ? "全节点" : "指定节点"}${item.enabled ? "" : "，已停用"}）`);
    parts.push(`涉及 ${policies.length} 个源地址出口映射，含 ${labels.join("、")}${policies.length > 3 ? "等" : ""}。`);
  }
  if (taskError.value) parts.push("暂时无法核实该版本的手工待办，请查阅最新任务。");
  else if (taskCount.value) parts.push(`打开时节点 ${target.node.id} 有 ${taskCount.value} 项手工待办，可能包含原设备的历史任务。`);
  if (taskProblem.value) parts.push(taskProblem.value);
  return parts.join("");
});

function recordTaskConflict(error: unknown): boolean {
  if (!manualTarget.value || !(error instanceof ApiError)) return false;
  if (error.code === "SOURCE_POLICY_TASK_PENDING") {
    taskProblem.value = "上次切换时，同一 SSH 端点仍有手工待办。请按原目标查找，任务可能登记在其他节点 ID 下。处理并确认后再切换。";
  } else if (error.code === "SOURCE_POLICY_TARGET_BLOCKED") {
    taskProblem.value = "多个 BIRD 实例共用同一主机。请先核对所有实例，移除同一端点上的源地址出口映射并处理历史待办。勿直接卸载共享服务。";
  } else if (error.code === "SOURCE_POLICY_TASK_LIMIT") {
    taskProblem.value = "手工任务已达上限。请先处理并确认队列中的待办，再重试。";
  } else return false;
  void nextTick(() => taskPanel.value?.focus());
  return true;
}

const fieldMappings = [
  [/节点名称/, "nodeEditorName"],
  [/SSH 目标|SSH 连接地址|节点地址/, "nodeEditorSshHost"],
  [/SSH 用户/, "nodeEditorSshUser"],
  [/SSH 端口/, "nodeEditorSshPort"],
  [/Router ID/, "nodeEditorRouterId"],
  [/IGP 地址/, "nodeEditorIgpAddress"],
  [/监听端口|本地监听端口/, "nodeEditorPort"],
  [/主配置/, "nodeEditorMainConfigPath"],
  [/生成配置/, "nodeEditorGeneratedConfigPath"],
  [/Socket/, "nodeEditorSocketPath"],
] as const;

function resetDraft(node: ManagedNode | null): void {
  review.begin(node);
  reviewRules(node);
  agentReview.value = null;
  unconfirmedRemoval.value = false;
  editingId.value = node?.id ?? null;
  systemPreset.value = node?.mainConfigPath === "/etc/bird.conf" ? "openwrt" : "linux";
  Object.assign(draft, {
    name: node?.name ?? "",
    transport: node?.transport ?? "agent",
    sshHost: node?.sshHost ?? "",
    sshPort: node?.sshPort ?? 22,
    sshUser: node?.sshUser ?? "",
    sshIdentity: node?.sshIdentity ?? "managed",
    deploymentMode: node?.deploymentMode ?? "include",
    mainConfigPath: node?.mainConfigPath ?? "/etc/bird/bird.conf",
    generatedConfigPath: node?.generatedConfigPath ?? "/var/lib/birdbox/generated.conf",
    socketPath: node?.socketPath ?? "/run/bird/bird.ctl",
    routerId: node?.routerId ?? "",
    igpAddress: node?.igpAddress ?? null,
    listenPort: node?.listenPort ?? 179,
    directProtocol: structuredClone(node?.directProtocol ?? { enabled: true, name: "birdbox_direct", ipv4: true, ipv6: true, interfaces: [] }),
    kernelProtocol: structuredClone(node?.kernelProtocol ?? { enabled: true, name: "birdbox_kernel", ipv4: true, ipv6: true, import: "none", export: "all", table: null, scanTime: 60, persist: false }),
  });
  clearVerification();
  onboardingStatus.value = node ? "已接入" : "等待连接测试";
  onboardingState.value = node ? "ready" : "";
  setup.value = null;
  onboardingAgentId.value = node?.id ?? null;
  resetAgentView(node?.transport === "agent" ? node.id : undefined);
  if (form.value) clearFormValidation(form.value);
}

function rpkiResourceDetails(resource: RpkiSource): Array<{ label: string; value: string }> {
  if (resource.sourceType === "file") {
    return [
      ...(resource.file4 === null ? [] : [{ label: "IPv4 文件", value: resource.file4 }]),
      ...(resource.file6 === null ? [] : [{ label: "IPv6 文件", value: resource.file6 }]),
    ];
  }
  return [{
    label: resource.transport === "ssh" ? "RPKI SSH" : "RPKI-RTR",
    value: `${resource.remote}:${resource.port}`,
  }];
}

function rpkiResourceAction(resource: RpkiSource): string {
  if (resource.sourceType === "file") return "先将 ROA 文件同步到上述路径并配置持续更新，再运行准备脚本。";
  return resource.transport === "ssh"
    ? "确认新节点可访问该 SSH 服务，且 BIRD 使用的用户、私钥与远端公钥已部署。"
    : "确认新节点可访问该 RPKI-RTR 地址和端口；使用 TCP-MD5 时还需确认两端密钥一致。";
}

function applySystemPreset(preset: NodeSystemPreset): void {
  systemPreset.value = preset;
  Object.assign(draft, preset === "openwrt" ? {
    mainConfigPath: "/etc/bird.conf",
    generatedConfigPath: "/etc/birdbox/generated.conf",
    socketPath: "/var/run/bird.ctl",
  } : {
    mainConfigPath: "/etc/bird/bird.conf",
    generatedConfigPath: "/var/lib/birdbox/generated.conf",
    socketPath: "/run/bird/bird.ctl",
  });
  changed();
}

function open(node: ManagedNode | null): void {
  resetDraft(node);
  opened.value = true;
  showDialog(dialog.value);
  void nextTick(() => {
    if (pathSettings.value) {
      const hasSpace = window.matchMedia("(min-width: 641px) and (min-height: 760px)").matches;
      pathSettings.value.open = hasSpace && (!node || node.deploymentMode === "include");
    }
    dialog.value?.querySelector(".form-body")?.scrollTo({ top: 0 });
    dialog.value?.querySelector<HTMLInputElement>("#nodeEditorName")?.focus({ preventScroll: true });
  });
}

function closeEditor(): void {
  closeDialog(dialog.value, () => {
    opened.value = false;
    reviewRules(null);
    agentReview.value = null;
    unconfirmedRemoval.value = false;
    conflict.value = null;
    resetAgentView();
    setup.value = null;
    clearVerification();
  });
}

function close(): void {
  if (!pending.value) closeEditor();
}

async function refreshAfterWrite(message: string, nodeId?: string): Promise<void> {
  closeEditor();
  try {
    await loadDashboard(nodeId);
    dispatchToast(message, "success");
  } catch {
    dispatchToast(message + "。列表刷新失败，请刷新页面核对。", "error");
  }
}

function onboardingPayload(): NodeMutationRequest {
  const value = toRaw(draft);
  return {
    ...(editingId.value ? { id: editingId.value } : isAgent.value && onboardingAgentId.value ? { id: onboardingAgentId.value } : {}),
    name: String(value.name),
    transport: value.transport,
    sshHost: isSsh.value ? String(value.sshHost || "") || null : null,
    sshPort: isSsh.value ? Number(value.sshPort) : null,
    sshUser: isSsh.value ? String(value.sshUser || "") || null : null,
    sshIdentity: value.sshIdentity,
    deploymentMode: value.deploymentMode,
    mainConfigPath: String(value.mainConfigPath),
    generatedConfigPath: String(value.generatedConfigPath),
    socketPath: String(value.socketPath),
    routerId: String(value.routerId),
    igpAddress: value.igpAddress === null || value.igpAddress === undefined || value.igpAddress === "" ? null : String(value.igpAddress),
    listenPort: Number(value.listenPort),
    directProtocol: value.directProtocol,
    kernelProtocol: value.kernelProtocol,
  };
}

function changed(): void {
  if (editing.value && !verified.value) return;
  clearVerification();
  onboardingStatus.value = "等待连接测试";
  onboardingState.value = "";
  if (!editing.value) setup.value = null;
}

function resolveConflict(useSaved: boolean): void {
  review.accept(useSaved, resetDraft, () => {
    unconfirmedRemoval.value = false;
    reviewRules(review.saved());
    changed();
    if (form.value) clearFormValidation(form.value);
  });
}

async function generateScript(kind: "setup" | "upgrade" | "reinstall" | "rotate"): Promise<void> {
  const nodeId = editingId.value;
  if (!form.value || pending.value || agentReview.value || unconfirmedRemoval.value
    || (kind === "setup" ? !validateForm(form.value) : !nodeId)) return;
  let body: string | undefined;
  if (kind === "setup") body = JSON.stringify(onboardingPayload());
  if (kind === "upgrade" || kind === "reinstall") {
    const inventoryRevision = review.revision.value;
    if (conflict.value || inventoryRevision == null || dashboard.value?.inventoryRevision !== inventoryRevision) {
      setup.value = null;
      review.recordConflict(new ApiError("请先核对最新节点再生成安装脚本", { code: "STATE_CONFLICT" }));
      return;
    }
    body = JSON.stringify({ inventoryRevision });
  }
  if (kind === "rotate") {
    const saved = dashboard.value?.inventory.nodes.find(item => item.id === nodeId);
    if (!saved || saved.transport !== "agent" || review.revision.value == null || conflict.value) {
      dispatchToast("请先刷新列表，核对节点后再重置凭据", "error");
      return;
    }
    // Never install an unreviewed path from the open editor.
    body = JSON.stringify({ ...saved, inventoryRevision: review.revision.value, rotateCredential: true });
  }
  const title = { setup: "脚本", upgrade: "Agent 升级脚本", reinstall: "重新安装脚本", rotate: "新凭据脚本" }[kind];
  const suffix = kind === "upgrade" ? "agent-upgrade-script" : "reinstall-script";
  const url = kind === "setup" || kind === "rotate" ? "/api/nodes/setup-script" : `/api/nodes/${encodeURIComponent(nodeId!)}/${suffix}`;
  pending.value = true;
  setup.value = null;
  // Generating another setup token invalidates the previously tested Agent.
  if (kind === "setup") changed();
  else clearVerification();
  onboardingStatus.value = "正在生成";
  onboardingState.value = "";
  try {
    const result = await api<NodeSetupScriptResponse>(url, { method: "POST", body });
    if (typeof result?.script !== "string" || !result.script.trim()
      || (kind !== "setup" && result.nodeId !== nodeId)
      || (isAgent.value && kind === "setup" && (typeof result.nodeId !== "string" || !result.nodeId.trim()))) {
      throw new ApiError("未收到完整的节点脚本，请检查控制器响应", { code: "INVALID_RESPONSE" });
    }
    setup.value = {
      script: result.script,
      setupScriptUrl: result.setupScriptUrl,
      includeLine: result.includeLine,
    };
    if (kind === "setup") onboardingAgentId.value = result.nodeId ?? onboardingAgentId.value;
    onboardingStatus.value = title + "已生成";
    if (kind === "reinstall") dispatchToast("重新安装脚本已生成，请在目标节点以 root 执行", "success");
    if (kind === "rotate") {
      resetAgentView(nodeId ?? undefined);
      dispatchToast("旧凭据已撤销，请在目标节点安装新脚本", "success");
    }
  } catch (error) {
    onboardingStatus.value = "生成失败";
    onboardingState.value = "error";
    if (kind !== "setup") review.recordConflict(error);
    if (kind === "rotate") {
      const uncertain = error instanceof ApiError && (error.unknownOutcome || !error.status || error.code === "INVALID_RESPONSE");
      if (uncertain) {
        onboardingStatus.value = "重置结果未确认，旧凭据可能已失效，请核对 Agent 状态";
        resetAgentView(nodeId ?? undefined);
      }
      dispatchToast(uncertain ? "旧凭据可能已失效。请刷新并核对节点状态，必要时重新生成安装脚本。" :
        error instanceof Error ? error.message : "凭据重置失败", "error");
    } else if (kind === "reinstall") dispatchToast(error instanceof Error ? error.message : "生成重新安装脚本失败", "error");
    else presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

async function promoteToAgent(): Promise<void> {
  const nodeId = editingId.value;
  if (!nodeId || pending.value || readingTasks.value || conflict.value || agentReview.value || unconfirmedRemoval.value) return;
  const snapshot = dashboard.value;
  const saved = snapshot?.inventory.nodes.find(node => node.id === nodeId);
  if (!saved || saved.transport !== "ssh" || review.revision.value == null || snapshot?.inventoryRevision !== review.revision.value) {
    review.recordConflict(new ApiError("节点库存已变化，请重新核对", { code: "STATE_CONFLICT" }));
    return;
  }
  // Promotion always uses the controller's saved paths, never an unsaved draft.
  const target = promotionTarget(saved, review.revision.value);
  if (!window.confirm(
    `将 ${saved.name}（${saved.id}，SSH ${saved.sshHost}:${saved.sshPort}）切换为 Agent 管理？\n`
    + `控制器会按已保存的库存版本 ${target.revision} 重新下发配置。未保存的编辑不会提交。\n`
    + `主配置 ${target.submitted.mainConfigPath}\n受管配置 ${target.submitted.generatedConfigPath}\n控制套接字 ${target.submitted.socketPath}\n`
    + ruleSummary.value
    + "切换前请处理并确认同一 SSH 端点的手工规则任务。即使队列已清空，也要核对 systemd 等开机恢复服务。确认不影响共享实例后，停用旧规则服务，防止重启时覆盖 Agent 规则。",
  )) return;
  pending.value = true;
  reviewedPost = `/api/nodes/${encodeURIComponent(nodeId)}/promote-agent`;
  try {
    const result = await api<NodeMutationResponse>(reviewedPost, {
      method: "POST", body: JSON.stringify({ inventoryRevision: target.revision }),
    });
    if (result.node.transport !== "agent" || checkAgentTarget(target, {
      inventoryRevision: result.inventoryRevision ?? null, inventory: result.inventory,
    }) !== "confirmed") {
      await reviewAgentResult(target);
      return;
    }
    await refreshAfterWrite("节点已切换为 Agent 管理", result.node.id);
  } catch (error) {
    if (error instanceof ApiError && (error.committed || error.unknownOutcome)) {
      await reviewAgentResult(target, error.committed);
      return;
    }
    if (recordTaskConflict(error)) return;
    review.recordConflict(error);
    dispatchToast(error instanceof Error ? error.message : "切换 Agent 失败", "error");
  } finally {
    reviewedPost = null;
    pending.value = false;
  }
}

async function testConnection(): Promise<void> {
  if (pending.value || agentReview.value || unconfirmedRemoval.value || !form.value || !validateForm(form.value)) return;
  pending.value = true;
  clearVerification();
  onboardingStatus.value = isAgent.value ? "正在检查 Agent 注册与 BIRD" : "正在检查 SSH、Include 与 BIRD";
  onboardingState.value = "";
  try {
    const result = await api<NodeTestResponse>("/api/nodes/test", {
      method: "POST",
      body: JSON.stringify(onboardingPayload()),
    });
    if (!result.ok || !result.runtime?.bird2) throw new Error("节点未确认正在运行 BIRD 2，请重新测试连接");
    if (isAgent.value && !editing.value) {
      if (typeof result.onboardingPreviewId !== "string" || !result.onboardingPreviewId.trim()) throw new Error("缺少 Agent 接入检查凭据，请重新测试连接");
      onboardingPreviewId.value = result.onboardingPreviewId;
      expiresAt = Date.now() + verificationLifetimeMs;
      expiryTimer = window.setTimeout(expireVerification, verificationLifetimeMs);
    }
    verified.value = true;
    onboardingStatus.value = `${result.runtime.version ?? "BIRD 2"} · 检查通过${editing.value ? "，保存时将重新同步配置" : ""}`;
    onboardingState.value = "ready";
    dispatchToast("节点接入检查通过", "success");
  } catch (error) {
    clearVerification();
    onboardingStatus.value = "检查失败";
    onboardingState.value = "error";
    presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

async function copyScript(): Promise<void> {
  try {
    if (!setup.value) return;
    await copyText(setup.value.script);
    dispatchToast("完整准备脚本已复制", "success");
  } catch {
    dispatchToast("无法访问剪贴板，请手动选择脚本内容", "error");
  }
}

async function copyDirectSetupCommand(): Promise<void> {
  try {
    await copyText(directSetupCommand.value);
    dispatchToast("一键执行命令已复制", "success");
  } catch {
    dispatchToast("无法访问剪贴板，请手动选择一键执行命令", "error");
  }
}

function reviewAgentResult(target: AgentTarget, cleanupPending = false): Promise<void> {
  // A lost write may already have consumed the ticket or changed the
  // transport. Never reuse the old test or installer to settle that question.
  clearVerification();
  setup.value = null;
  agentReview.value = { ...target, cleanupPending };
  void nextTick(() => dialog.value?.querySelector(".form-body")?.scrollTo({ top: 0 }));
  return verifyAgent();
}

async function verifyAgent(): Promise<void> {
  const attempt = agentReview.value;
  if (!attempt || !isDialogActive(dialog.value)) return;
  const generation = loadGeneration.value;
  const current = dashboard.value;
  pending.value = true;
  confirmedRevision.value = null;
  reviewStatus.value = "正在读取最新库存…";
  try {
    const snapshot = await readDashboardSnapshot(current?.node?.id ?? null, current?.selectedPeer?.id ?? null);
    if (agentReview.value !== attempt || !isDialogActive(dialog.value)) return;
    const state = checkAgentTarget(attempt, snapshot);
    if (state === "confirmed" && adoptDashboardSnapshot(snapshot, generation)) {
      if (attempt.operation === "promote") {
        confirmedRevision.value = snapshot.inventoryRevision;
        reviewStatus.value = "已在最新库存中确认该节点由 Agent 管理。";
        return;
      }
      closeEditor();
      dispatchToast(`节点已添加，已在库存中核对 Agent ${attempt.id}。请检查在线状态和下发结果。`, "success");
      return;
    }
    reviewStatus.value = state === "ssh" ? "最新库存仍显示 SSH 管理，切换结果尚未确认。"
      : state === "different" ? "库存中相同 ID 的节点类型或配置与提交内容不一致。"
      : state === "missing" ? "最新库存中尚未找到这个节点。"
      : "暂时无法确认库存版本，请稍后核对。";
  } catch {
    if (agentReview.value === attempt) reviewStatus.value = "无法读取最新库存，请检查连接后重新核对。";
  } finally {
    pending.value = false;
  }
}

async function save(): Promise<void> {
  if (saveDisabled.value || !form.value || !validateForm(form.value)) return;
  expireVerification();
  if (!editing.value && (!verified.value || !onboardingAgentId.value || !onboardingPreviewId.value)) {
    dispatchToast("请先完成节点连接测试", "error");
    return;
  }
  if (readingTasks.value && ruleChanges.value.length) return;
  const original = review.saved();
  const warnings: string[] = [];
  if (original?.transport === "ssh" && (draft.sshHost !== original.sshHost || Number(draft.sshPort) !== original.sshPort)) {
    warnings.push(`原地址 ${original.sshHost}:${original.sshPort}\n新地址 ${draft.sshHost}:${draft.sshPort}\n预检通过后将向新地址重新下发配置，原主机的配置不会自动清理。`);
  }
  const ruleChange = ruleSummary.value && ruleChanges.value.length ? ruleChanges.value.join("\n") : "";
  if (ruleChange) warnings.push(`${ruleSummary.value}\n${ruleChange}\n保存后请查看手工规则任务。`);
  if (warnings.length && !window.confirm(`保存节点 ${editingId.value} 的变更？\n${warnings.join("\n")}`)) return;
  pending.value = true;
  const id = editingId.value;
  const submitted = onboardingPayload();
  const agentId = onboardingAgentId.value;
  reviewedPost = id ? null : "/api/nodes";
  try {
    const result = await api<NodeMutationResponse>(id ? `/api/nodes/${encodeURIComponent(id)}` : "/api/nodes", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify({
        ...submitted,
        ...(id ? { inventoryRevision: review.revision.value ?? undefined, resync: verified.value }
          : { onboardingPreviewId: onboardingPreviewId.value }),
      }),
    });
    const message = id ? `节点已更新，${deploymentSummary(result.deployment)}`
      : result.deployment?.nodeIds?.length ? "节点已添加并下发全局配置" : "节点已添加";
    await refreshAfterWrite(message + (ruleChange ? "。请在源地址出口映射中核对手工规则任务。" : ""), result.node.id);
  } catch (error) {
    if (!id && agentId && error instanceof ApiError && error.unknownOutcome) {
      await reviewAgentResult({ operation: "create", id: agentId, submitted, revision: review.revision.value });
      return;
    }
    if (error instanceof ApiError && error.committed) {
      closeEditor();
      dispatchToast(error.message, "error");
      return;
    }
    if (recordTaskConflict(error)) return;
    if (editing.value) review.recordConflict(error);
    if (error instanceof ApiError && error.code === "ONBOARDING_PREVIEW_STALE") {
      clearVerification();
      onboardingStatus.value = "请重新测试连接";
      onboardingState.value = "error";
    }
    presentFormError(form.value, error, fieldMappings);
  } finally {
    reviewedPost = null;
    pending.value = false;
  }
}

function showCleanup(node: ManagedNode, status: CleanupStatus, requestId?: string): void {
  retirementId.value = requestId;
  cleanupNode.value = node;
  cleanupStatus.value = status;
  cleanupRules.value = ruleSummary.value;
  showDialog(cleanupDialog.value);
}

function nodeTarget(node: ManagedNode): string {
  if (node.transport === "agent") return "Agent " + node.id;
  if (node.transport === "local") return "本机 " + node.name;
  return `SSH ${node.sshUser ? node.sshUser + "@" : ""}${node.sshHost}:${node.sshPort}`;
}

async function retire(force: boolean): Promise<void> {
  if (pending.value || readingTasks.value || conflict.value || agentReview.value || review.revision.value == null) return;
  const node = dashboard.value?.inventory.nodes.find((item) => item.id === editingId.value);
  if (!node || pending.value) return;
  const rules = ruleSummary.value
    ? `\n${ruleSummary.value}删除不会自动清理该设备的系统规则和旧开机服务。请保留原目标信息，核对手工规则任务。` : "";
  if (!force) {
    if (!window.confirm(`删除节点 ${node.name}（${nodeTarget(node)}）？Birdbox 会先清空受管配置。删除完成后，请按页面提示清理节点上的接入设置。${rules}`)) return;
  } else {
    const inventory = dashboard.value?.inventory;
    if (!inventory) return;
    const counts = [
      ["Sessions", inventory.sessions.filter((item) => item.nodeId === node.id).length],
      ["Peers", inventory.peers.filter((item) => item.nodeId === node.id).length],
      ["iBGP 域", inventory.ibgpDomains.filter(item => item.members.some(member => member.nodeId === node.id)).length],
      ["OSPF 域", inventory.ospfDomains.filter(item => item.nodeConfigs.some(member => member.nodeId === node.id)).length],
      ["Defines", inventory.defines.filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["Functions", inventory.functions.filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["Filters", inventory.filters.filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["RPKI", inventory.rpki.filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["指定节点的源地址出口", (inventory.sourcePolicies ?? []).filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["Static", inventory.staticProtocols.filter((item) => item.nodeId === node.id).length],
      ["Direct", inventory.directProtocols.filter((item) => item.nodeId === node.id).length],
      ["Kernel", inventory.kernelProtocols.filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["Pipe", (inventory.pipeProtocols ?? []).filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
    ].map(([label, count]) => `${label} ${count}`).join("、");
    if (!window.confirm(`强制删除 ${node.name}（${nodeTarget(node)}）？关联资源包括 ${counts}。多节点资源会移除此节点，关联邻接也会从库存移除。此操作不会下发或清理远端配置。${rules}`)) return;
    const confirmation = `强制删除 ${node.id}`;
    if (window.prompt(`请输入“${confirmation}”以确认：`) !== confirmation) return;
  }
  pending.value = true;
  try {
    const result = await api<ResourceDeleteResponse & { cleanupRequired: boolean; retirementRequestId?: string }>(`/api/nodes/${encodeURIComponent(node.id)}${force ? "?force=true" : ""}`, {
      method: "DELETE", body: JSON.stringify({ inventoryRevision: review.revision.value ?? undefined }),
    });
    showCleanup(node, result.cleanupRequired ? "manual" : "cleared", result.retirementRequestId);
    await refreshAfterWrite(result.cleanupRequired ? "节点已强制删除" : "节点已删除");
  } catch (error) {
    if (error instanceof ApiError && error.committed) {
      // A committed error reports inventory persistence but omits the
      // cleanupRequired receipt. Never infer remote cleanup from the URL.
      showCleanup(node, "pending", error.requestId ?? undefined);
      closeEditor();
    } else {
      if (recordTaskConflict(error)) return;
      review.recordConflict(error);
      if (error instanceof ApiError && error.unknownOutcome) {
        unconfirmedRemoval.value = true;
        setup.value = null;
        clearVerification();
        await nextTick();
        removalWarning.value?.focus();
        return;
      }
    }
    dispatchToast(error instanceof Error ? error.message : "节点删除失败", "error");
  } finally {
    pending.value = false;
  }
}

function handleCreate(event: CustomEvent<{ kind: string }>): void {
  if (event.detail.kind === "nodes") open(null);
}

function handleEdit(event: CustomEvent<{ kind: string; id: string }>): void {
  if (event.detail.kind !== "nodes") return;
  const node = dashboard.value?.inventory.nodes.find((item) => item.id === event.detail.id) ?? null;
  if (node) open(node);
}

onMounted(() => {
  window.addEventListener("birdbox:resource-create", handleCreate);
  window.addEventListener("birdbox:resource-edit", handleEdit);
});
onBeforeUnmount(() => {
  opened.value = false;
  agentReview.value = null;
  clearVerification();
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="nodeDialog" ref="dialog" class="editor-dialog form-dialog node-form-dialog" aria-labelledby="nodeDialogTitle" @cancel.prevent="close">
    <form id="nodeForm" ref="form" novalidate :aria-busy="pending" @submit.prevent="save" @input="changed">
      <FormHeader title-id="nodeDialogTitle" icon="server" :title="editing ? '编辑受管节点' : '添加受管节点'" :busy="pending" @close="close">
        <template v-if="agentReview?.operation === 'promote'">按提交前的节点 ID 和已保存路径核对管理方式</template>
        <template v-else-if="isAgent">Agent 主动连接主控，无需公网 SSH 地址</template>
        <template v-else-if="isSsh">通过 SSH 管理节点的 BIRD 配置</template>
        <template v-else>管理本机的 BIRD 配置</template>
      </FormHeader>
      <div class="form-body">
        <section v-if="agentReview?.operation === 'promote'" class="node-onboarding promotion-review"
          aria-label="核对 Agent 切换结果" aria-live="polite">
          <div class="node-onboarding-head"><strong>核对 Agent 切换结果</strong></div>
          <p>{{ agentReview.submitted.name }}（{{ agentReview.id }}）</p>
          <dl>
            <dt>主配置</dt><dd>{{ agentReview.submitted.mainConfigPath }}</dd>
            <dt>生成配置</dt><dd>{{ agentReview.submitted.generatedConfigPath }}</dd>
            <dt>Socket</dt><dd>{{ agentReview.submitted.socketPath }}</dd>
          </dl>
          <p v-if="agentReview.cleanupPending" role="alert">切换已提交，控制器正在重试收尾。请等待恢复完成，勿重复切换。</p>
          <p role="status"><strong>{{ reviewStatus }}</strong></p>
          <p v-if="confirmedAgent">请检查 Agent 在线状态、邻居和路由。确认管理链路稳定后再处理原 SSH 授权。</p>
          <p v-else>请保留 SSH 授权和已安装的 Agent，暂停下发、切换和重装。核对操作审计与恢复状态后，再读取最新库存。</p>
          <div class="node-onboarding-actions">
            <button class="secondary-button" type="button" :disabled="pending" @click="verifyAgent">重新核对切换结果</button>
            <button v-if="confirmedAgent" class="primary-button" type="button" @click="open(confirmedAgent)">查看 Agent 节点</button>
          </div>
        </section>
        <section v-else-if="agentReview" class="node-onboarding" aria-label="节点添加结果待核对" aria-live="polite">
          <div class="node-onboarding-head"><strong>节点添加结果待核对</strong></div>
          <p>Agent {{ agentReview.id }} · {{ agentReview.submitted.name }}</p>
          <p role="status">{{ reviewStatus }}</p>
          <p>请先核对节点列表和操作审计。保留当前 Agent，避免重复添加或重装。</p>
          <button class="secondary-button" type="button" :disabled="pending" @click="verifyAgent">重新核对添加结果</button>
        </section>
        <div v-show="agentReview?.operation !== 'promote'" class="dialog-grid" :inert="pending || !!agentReview || unconfirmedRemoval">
          <div class="field"><label for="nodeEditorName">节点名称</label><input id="nodeEditorName" v-model.trim="draft.name" maxlength="80" required></div>
          <div class="field"><label for="nodeEditorRouterId">Router ID</label><input id="nodeEditorRouterId" v-model.trim="draft.routerId" placeholder="例如 10.0.0.1" required></div>
          <div class="field"><label for="nodeEditorIgpAddress">IGP 地址（BGP 建邻）</label><input id="nodeEditorIgpAddress" v-model.trim="draft.igpAddress" aria-describedby="nodeIgpHint" placeholder="IPv4 或 IPv6，可选"><small id="nodeIgpHint">新建 iBGP / eBGP 时自动填入，留空可手动选择。</small></div>
          <div class="field"><label for="nodeEditorPort">默认会话端口</label><input id="nodeEditorPort" v-model.number="draft.listenPort" type="number" inputmode="numeric" min="1" max="65535" required></div>
          <template v-if="isSsh">
            <div id="sshHostField" class="field full-width"><label for="nodeEditorSshHost">SSH 连接地址</label><input id="nodeEditorSshHost" v-model.trim="draft.sshHost" placeholder="公网地址或可解析主机名" required><small v-if="editing">可修改为公网地址；已有会话和 IGP 地址不会被自动改写。</small></div>
            <div class="field"><label for="nodeEditorSshUser">SSH 用户</label><input id="nodeEditorSshUser" v-model.trim="draft.sshUser" placeholder="birdbox" required :disabled="editing"></div>
            <div class="field"><label for="nodeEditorSshPort">SSH 端口</label><input id="nodeEditorSshPort" v-model.number="draft.sshPort" type="number" inputmode="numeric" min="1" max="65535" required><small v-if="editing">可修改为公网 SSH 服务端口。</small></div>
          </template>
          <div v-if="!editing" class="field node-system-preset full-width">
            <span class="field-label">系统预设</span>
            <div class="segmented-control" role="radiogroup" aria-label="节点系统预设">
              <label><input :checked="systemPreset === 'linux'" type="radio" name="nodeSystemPreset" value="linux" @change="applySystemPreset('linux')"><span>Linux</span></label>
              <label><input :checked="systemPreset === 'openwrt'" type="radio" name="nodeSystemPreset" value="openwrt" @change="applySystemPreset('openwrt')"><span>OpenWrt</span></label>
            </div>
          </div>
          <details id="nodeBirdPaths" ref="pathSettings" class="node-path-settings full-width">
            <summary>
              <UiIcon name="next" :size="16" />系统 BIRD 路径
              <small>{{ editing ? '查看配置' : '查看或修改' }}</small>
            </summary>
            <div class="dialog-grid node-path-grid">
              <div class="field full-width"><label for="nodeEditorMainConfigPath">主配置</label><input id="nodeEditorMainConfigPath" v-model.trim="draft.mainConfigPath" required :disabled="editing"></div>
              <div class="field"><label for="nodeEditorGeneratedConfigPath">生成配置</label><input id="nodeEditorGeneratedConfigPath" v-model.trim="draft.generatedConfigPath" required :disabled="editing"></div>
              <div class="field"><label for="nodeEditorSocketPath">控制 Socket</label><input id="nodeEditorSocketPath" v-model.trim="draft.socketPath" required :disabled="editing"></div>
            </div>
          </details>
          <p v-if="!agentReview && readingTasks" class="dialog-note full-width" role="status">正在核对手工规则任务…</p>
          <section v-if="!agentReview && ruleSummary" ref="taskPanel" class="node-onboarding node-rule-impact full-width"
            aria-label="源地址出口规则影响" tabindex="-1">
            <div class="node-onboarding-head"><strong>源地址出口规则需手工核对</strong></div>
            <p class="dialog-note" :role="taskProblem ? 'alert' : 'status'">{{ ruleSummary }}</p>
            <p v-for="change in ruleChanges" :key="change" class="dialog-note">{{ change }}</p>
            <p class="dialog-note">本机或 SSH 节点只自动更新 BIRD 配置。迁移、切换或删除前，请按原目标核对系统规则和旧开机服务。</p>
            <div class="node-onboarding-actions">
              <button type="button" class="secondary-button" @click="emit('tasks')">查看手工规则任务</button>
            </div>
          </section>
          <section v-if="!editing && globalRpkiResources.length" id="nodeGlobalRpkiWarning" class="node-rpki-warning full-width" role="status" aria-live="polite">
            <div class="node-rpki-warning-head"><strong>全节点 RPKI 前置条件</strong><span>{{ globalRpkiResources.length }} 个资源</span></div>
            <p>这些资源会自动应用到新节点。请在测试连接前完成对应处理；不适用于该节点时，请先到 RPKI 资源中把作用域改为指定节点。</p>
            <ul><li v-for="resource in globalRpkiResources" :key="resource.id"><strong>{{ resource.label }}</strong><div v-for="detail in rpkiResourceDetails(resource)" :key="`${resource.id}:${detail.label}:${detail.value}`"><span>{{ detail.label }}</span><code>{{ detail.value }}</code></div><p class="node-rpki-action"><span>处理</span>{{ rpkiResourceAction(resource) }}</p></li></ul>
          </section>
          <section v-if="!editing && globalSourcePolicies.length" id="nodeGlobalSourcePolicyWarning" class="node-rpki-warning full-width" role="status" aria-live="polite">
            <div class="node-rpki-warning-head"><strong>全节点源地址出口映射</strong><span>{{ globalSourcePolicies.length }} 个映射集</span></div>
            <p>新节点接入时会自动下发这些 BIRD 映射和系统 ip rule。若映射仍包含旧 SSH 节点，请先升级该节点为 Agent，旧节点不会被自动执行规则。</p>
            <ul><li v-for="resource in globalSourcePolicies" :key="resource.id"><strong>{{ resource.label }}</strong><div><span>规模</span><code>{{ resource.groups.length }} 个出口组 · {{ resource.groups.reduce((count, group) => count + group.sources.length, 0) }} 条源 CIDR</code></div><p class="node-rpki-action"><span>处理</span>不适用于该节点时，请先把映射集作用域改为指定节点。</p></li></ul>
          </section>
          <section v-if="!agentReview && (!editing || isAgent || isSsh)" id="nodeOnboardingPanel" class="node-onboarding full-width">
            <div class="node-onboarding-head"><strong>{{ editing && canReinstall ? "重新安装" : "节点接入" }}</strong><span :class="onboardingState" role="status">{{ onboardingStatus }}</span></div>
            <AgentOnboardingSteps v-if="opened && isAgent" :agent-id="onboardingAgentId" :verified="verified" :managed="editing" />
            <p v-if="!editing" class="dialog-note">在目标节点以 root 执行接入脚本，等待 Agent 注册后测试连接。BIRD 和候选配置检查通过后，请在 5 分钟内保存节点，届时将下发适用的全局配置和系统规则。</p>
            <template v-else-if="canReinstall">
              <p class="dialog-note">先安装并启动 BIRD 2，再以 root 执行脚本。脚本沿用已保存的节点身份和路径，节点、会话、策略及 OSPF 配置均会保留。</p>
              <p v-if="isAgent" class="dialog-note">生成脚本不会中断原 Agent。新凭据注册后，旧凭据只能完成已接收的任务。迁移时请停止旧主机的 Agent，回迁需重新生成脚本。</p>
              <p v-if="isSsh" class="dialog-note">迁移后可修改 SSH 地址和端口，请核对会话地址和 IGP 地址。</p>
              <p class="dialog-note">执行成功后测试连接，再点“保存节点”预检并重新下发已有配置。</p>
            </template>
            <p v-else-if="isAgent" class="dialog-note">旧版整文件模式无法确认运行实例已加载配置。请按节点运维指南迁移到使用 Include 的 BIRD 2 实例，再接入 Agent。</p>
            <p v-else class="dialog-note">该 SSH 节点未使用托管密钥和 Include。请使用下方的“升级为 Agent 管理”恢复接入。</p>
            <div v-if="!editing || canReinstall" class="node-onboarding-actions">
              <button v-if="editing" id="reinstallNodeButton" class="secondary-button" type="button" :disabled="pending || !!conflict || review.revision.value == null" @click="generateScript('reinstall')">生成重新安装脚本</button>
              <button v-else id="generateNodeSetupButton" class="secondary-button" type="button" :disabled="pending" @click="generateScript('setup')">{{ pending && onboardingStatus === "正在生成" ? "正在生成" : "生成准备脚本" }}</button>
              <button id="testNodeConnectionButton" class="secondary-button" type="button" :disabled="pending" @click="testConnection">测试连接</button>
            </div>
            <div v-if="setup" id="nodeSetupGuide" class="node-setup-guide">
              <div class="setup-command"><div class="setup-guide-heading"><span>直接粘贴到目标节点 Shell（URL 15 分钟内有效，最多下载 3 次）</span><button id="copyNodeSetupCommandButton" class="secondary-button compact-command" type="button" @click="copyDirectSetupCommand">复制执行命令</button></div><code id="nodeSetupCommand">{{ directSetupCommand }}</code></div>
              <div class="setup-guide-heading"><span>完整脚本（可手动复制到节点）</span><button id="copyNodeSetupButton" class="secondary-button compact-command" type="button" @click="copyScript">复制完整脚本</button></div>
              <pre id="nodeSetupScript">{{ setup.script }}</pre>
              <div class="setup-include"><span>{{ legacy ? "需事先拆分并启用的 Include" : "主配置中的 Include" }}</span><code id="nodeIncludeLine">{{ setup.includeLine }}</code></div>
            </div>
            <AgentCredentialReset v-if="opened && editingId && isAgent && canReinstall" :key="editingId" :node-id="editingId"
              :disabled="pending || !!conflict || review.revision.value == null" @reset="generateScript('rotate')" />
          </section>
          <section v-if="!agentReview && editing && isSsh" id="nodeAgentUpgradePanel" class="node-onboarding full-width">
            <div class="node-onboarding-head"><strong>升级为 Agent 管理</strong><span>当前由 SSH 管理</span></div>
            <p v-if="legacy" class="dialog-note">升级前先按节点运维指南备份并拆分运行中的主配置。将受管协议放入同路径的 .agent.conf 片段，核对主配置中的 Include、device 协议和控制套接字。迁移期间请暂停 SSH 下发。</p>
            <p class="dialog-note">在目标节点执行升级脚本，确认 Agent 已连接后再切换。控制器会检查 BIRD 2 实例并重新下发配置。</p>
            <div class="node-onboarding-actions"><button class="secondary-button" type="button" :disabled="pending || !!conflict || review.revision.value == null" @click="generateScript('upgrade')">生成升级脚本</button><button class="primary-button" type="button" :disabled="pending || readingTasks || !!conflict || review.revision.value == null" @click="promoteToAgent">切换为 Agent</button></div>
          </section>
          <section v-if="editing && isAgent" id="nodeAgentSelfUpgradePanel" class="node-onboarding full-width">
            <div class="node-onboarding-head"><strong>Agent 版本</strong><span :class="agentStatus?.connected ? 'ready' : 'error'">{{ agentStatus?.connected ? `在线 · ${agentStatus.agentVersion}` : "未连接" }}</span></div>
            <p class="dialog-note">控制器会按节点架构下载当前发布版本，校验 SHA-256 后原子替换 Agent 并重启服务。节点现有 BIRD 配置不会改变。</p>
            <p v-if="agentStatus" class="node-agent-meta">{{ agentStatus.platform ?? "未知系统" }} · {{ agentStatus.architecture ?? "未知架构" }}<span v-if="agentStatus.hostname"> · {{ agentStatus.hostname }}</span></p>
            <div class="node-onboarding-actions">
              <button class="secondary-button" type="button" :disabled="pending || reading || waiting || alreadyCurrent || !agentStatus?.connected" @click="upgradeAgent">
                {{ upgrading ? "正在升级 Agent" : alreadyCurrent ? "已是当前版本" : "升级到当前版本" }}
              </button>
              <button class="secondary-button compact-command" type="button" :disabled="pending || reading" @click="loadAgentStatus">刷新状态</button>
            </div>
            <p v-if="agentUpgradeStatus" class="dialog-note" role="status" aria-live="polite">{{ agentUpgradeStatus }}</p>
          </section>
        </div>
        <p v-if="unconfirmedRemoval" ref="removalWarning" tabindex="-1" role="alert" class="protocol-notice">节点删除结果未确认。请先核对最新库存和操作审计，保留节点上的服务、授权和配置。</p>
        <InventoryConflict v-if="conflict" direct-edit :conflict="conflict" @compare="review.compare" @accept="resolveConflict" />
      </div>
      <div class="dialog-actions form-footer">
        <div v-if="editing && !agentReview" id="nodeRetireActions" class="node-retire-actions">
          <button id="deleteNodeButton" class="text-danger-button" type="button" :disabled="pending || readingTasks || !!conflict || review.revision.value == null" @click="retire(false)">删除节点</button>
          <details><summary>节点无法连接时删除</summary><button id="forceDeleteNodeButton" class="text-danger-button" type="button" :disabled="pending || readingTasks || !!conflict || review.revision.value == null" @click="retire(true)">强制删除</button></details>
        </div>
        <span v-else-if="agentReview?.operation === 'promote'" class="protocol-save-hint">核对仅查询库存</span>
        <span v-else-if="agentReview" class="protocol-save-hint">添加结果待核对</span>
        <span v-else class="protocol-save-hint">{{ verified ? (onboardingPreviewId ? '连接测试已通过，请在 5 分钟内保存' : '连接测试已通过') : '通过连接测试后即可保存' }}</span>
        <button class="secondary-button" type="button" data-close="nodeDialog" :disabled="pending" @click="close">{{ agentReview ? "关闭" : "取消" }}</button>
        <button v-if="agentReview?.operation !== 'promote'" id="saveNodeButton" class="primary-button" type="submit" :disabled="saveDisabled">{{ pending ? (editing ? "正在更新节点" : "正在添加节点") : "保存节点" }}</button>
      </div>
    </form>
  </dialog>

  <dialog id="nodeCleanupDialog" ref="cleanupDialog" aria-labelledby="nodeCleanupDialogTitle" @cancel.prevent="closeDialog(cleanupDialog)">
    <form method="dialog" @submit.prevent="closeDialog(cleanupDialog)">
      <div class="dialog-head"><span class="dialog-icon managed">!</span><div>
        <p class="eyebrow">{{ cleanupStatus === "pending" ? "控制器正在重试收尾" : "需要人工清理" }}</p>
        <h2 id="nodeCleanupDialogTitle">{{ cleanupStatus === "pending" ? "删除已提交，远端清理待核对" : cleanupStatus === "manual" ? "节点已强制删除" : "节点已删除，仍需人工清理" }}</h2>
      </div></div>
      <p v-if="cleanupNode" id="nodeCleanupTarget" class="dialog-note">
        {{ nodeTarget(cleanupNode) }} · 主配置 {{ cleanupNode.mainConfigPath }} · 生成配置 {{ cleanupNode.generatedConfigPath }} · Socket {{ cleanupNode.socketPath }}
      </p>
      <p v-if="cleanupStatus === 'pending'" class="dialog-note" role="alert">
        回执未确认受管配置是否已清空。先保留服务和授权，等待恢复完成。核对最新库存、操作审计和实际路由后，再按下列清单处理残留。
      </p>
      <section v-if="cleanupRules" class="node-onboarding node-rule-impact" aria-label="原设备手工规则清理">
        <div class="node-onboarding-head"><strong>原设备仍需核对系统规则</strong></div>
        <p class="dialog-note">{{ cleanupRules }}</p>
        <p class="dialog-note">即使已清空 BIRD 配置，旧 ip rule 和开机服务仍可能改变流量出口。请按原目标和历史规则人工核对，保留其他映射仍需的规则。</p>
        <div class="node-onboarding-actions">
          <button type="button" class="secondary-button" @click="emit('tasks')">查看手工规则任务</button>
        </div>
      </section>
      <ul v-if="cleanupNode" class="cleanup-list">
        <li v-if="cleanupStatus === 'manual'">强制删除只更新库存，未清空节点配置。请核对相关节点的邻接配置和系统路由规则。</li>
        <li v-else-if="cleanupStatus === 'cleared'">已确认清空受管配置。请继续核对主机上的接入设置。</li>
        <li v-if="cleanupNode.transport === 'agent'">停用该节点的 birdbox-agent 服务，清理它的环境文件和注册凭据。</li>
        <li v-if="cleanupNode.deploymentMode === 'include'">从主配置移除对应 include 行，执行 BIRD configure check，确认无误后重载并清理生成配置。</li>
        <li v-if="cleanupNode.transport === 'ssh'">核对 authorized_keys，移除仅供本控制器使用的公钥。</li>
        <li v-if="cleanupNode.mainConfigPath === '/etc/bird.conf'">如曾为 OpenWrt 修改 /etc/init.d/bird，请核对管理组参数。</li>
        <li>重新纳管或复用主机前核对 BIRD 当前配置。</li>
      </ul>
      <template v-if="retirementId && cleanupNode">
        <p class="dialog-note">稍后可在操作审计的“节点退役交接”中按节点 ID 核对主机清理。</p>
        <RetirementHandoff :key="retirementId" :node-id="cleanupNode.id" :request-id="retirementId" compact />
      </template>
      <div class="dialog-actions"><button class="primary-button" value="default">我已记录</button></div>
    </form>
  </dialog>
</template>

<style scoped>
.node-rule-impact { overflow-wrap: anywhere; }
.promotion-review { overflow-wrap: anywhere; line-height: 1.6; }
.promotion-review dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px 14px;
  padding: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.promotion-review dt { color: var(--muted); }
.promotion-review dd { margin: 0; font-family: monospace; }
.promotion-review [role="alert"] { font-weight: 600; }
</style>
