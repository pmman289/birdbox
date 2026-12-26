<script setup lang="ts">
import UiIcon from "../shared/UiIcon.vue";
import FormHeader from "../shared/FormHeader.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw } from "vue";

import type {
  NodeMutationRequest,
  NodeMutationResponse,
  NodeSetupScriptResponse,
  NodeTestResponse,
} from "@birdbox/contracts/api";
import type { ManagedNode, RpkiSource } from "@birdbox/contracts/inventory";
import { resourceExplicitlyScopesNode } from "@birdbox/contracts/resource-scope";
import { setupCommand } from "@birdbox/contracts/setup-command";

import { adoptDashboardSnapshot, loadDashboard, readDashboardSnapshot, useDashboardStore } from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";
import { copyText } from "../shared/copy-text";
import { deploymentSummary } from "../shared/deployment";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";
import InventoryConflict from "./InventoryConflict.vue";
import AgentCredentialReset from "./AgentCredentialReset.vue";
import { useInventoryReview } from "./use-inventory-review";
import { useAgentUpgrade } from "./use-agent-upgrade";
import { checkAgentCreation, type AgentCreation } from "./node-editor-review";

interface NodeDraft extends NodeMutationRequest {}
type NodeSystemPreset = "linux" | "openwrt";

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
const unconfirmedCreation = shallowRef<AgentCreation | null>(null);
const creationStatus = ref("");
const unconfirmedRemoval = ref(false);
const {
  agentStatus, agentUpgradeStatus, reading, upgrading, waiting, resetAgentView, loadAgentStatus, upgradeAgent,
} = useAgentUpgrade(pending);
const cleanupNode = ref<ManagedNode | null>(null);
const cleanupForced = ref(false);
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
const saveDisabled = computed(() => pending.value || !!conflict.value || !!unconfirmedCreation.value || (!editing.value && !verified.value));
const globalRpkiResources = computed(() => (
  dashboard.value?.inventory.rpki.filter((resource) => resource.enabled && resource.nodeIds === null) ?? []
));
const globalSourcePolicies = computed(() => (
  dashboard.value?.inventory.sourcePolicies.filter((resource) => resource.enabled && resource.nodeIds === null) ?? []
));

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
  unconfirmedCreation.value = null;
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
  if (!dialog.value?.open) dialog.value?.showModal();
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
  opened.value = false;
  unconfirmedCreation.value = null;
  unconfirmedRemoval.value = false;
  conflict.value = null;
  resetAgentView();
  setup.value = null;
  clearVerification();
  dialog.value?.close();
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
    changed();
    if (form.value) clearFormValidation(form.value);
  });
}

async function generateScript(kind: "setup" | "upgrade" | "reinstall" | "rotate"): Promise<void> {
  const nodeId = editingId.value;
  if (!form.value || pending.value || unconfirmedCreation.value || unconfirmedRemoval.value
    || (kind === "setup" ? !validateForm(form.value) : !nodeId)) return;
  let body: string | undefined;
  if (kind === "setup") body = JSON.stringify(onboardingPayload());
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
  const url = body ? "/api/nodes/setup-script" : `/api/nodes/${encodeURIComponent(nodeId!)}/${suffix}`;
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
    if (kind === "rotate") {
      review.recordConflict(error);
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
  if (!nodeId) return;
  pending.value = true;
  try {
    const result = await api<NodeMutationResponse>(`/api/nodes/${encodeURIComponent(nodeId)}/promote-agent`, { method: "POST" });
    await refreshAfterWrite("节点已切换为 Agent 管理", result.node.id);
  } catch (error) {
    if (error instanceof ApiError && error.committed) closeEditor();
    dispatchToast(error instanceof Error ? error.message : "切换 Agent 失败", "error");
  }
  finally { pending.value = false; }
}

async function testConnection(): Promise<void> {
  if (pending.value || unconfirmedCreation.value || unconfirmedRemoval.value || !form.value || !validateForm(form.value)) return;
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

async function checkCreation(): Promise<void> {
  const attempt = unconfirmedCreation.value;
  if (!attempt || !opened.value) return;
  const generation = loadGeneration.value;
  const current = dashboard.value;
  pending.value = true;
  creationStatus.value = "正在读取最新库存…";
  try {
    const snapshot = await readDashboardSnapshot(current?.node?.id ?? null, current?.selectedPeer?.id ?? null);
    if (unconfirmedCreation.value !== attempt || !opened.value) return;
    const state = checkAgentCreation(attempt, snapshot);
    if (state === "confirmed" && adoptDashboardSnapshot(snapshot, generation)) {
      closeEditor();
      dispatchToast(`节点已添加，已在库存中核对 Agent ${attempt.id}。请检查在线状态和下发结果。`, "success");
      return;
    }
    creationStatus.value = state === "different" ? "库存中相同 ID 的节点类型或配置与提交内容不一致。"
      : state === "missing" ? "最新库存中尚未找到这个节点。"
      : "暂时无法确认库存版本，请稍后核对。";
  } catch {
    if (unconfirmedCreation.value === attempt) creationStatus.value = "无法读取最新库存，请检查连接后重新核对。";
  } finally {
    pending.value = false;
  }
}

async function save(): Promise<void> {
  if (conflict.value || pending.value || unconfirmedCreation.value || !form.value || !validateForm(form.value)) return;
  expireVerification();
  if (!editing.value && (!verified.value || !onboardingAgentId.value || !onboardingPreviewId.value)) {
    dispatchToast("请先完成节点连接测试", "error");
    return;
  }
  pending.value = true;
  const id = editingId.value;
  const submitted = onboardingPayload();
  const agentId = onboardingAgentId.value;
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
    await refreshAfterWrite(message, result.node.id);
  } catch (error) {
    if (!id && agentId && error instanceof ApiError && error.unknownOutcome) {
      // Saving consumes the connection test on commit. Never offer that
      // ticket, the old script or another create while its result is unclear.
      clearVerification();
      setup.value = null;
      unconfirmedCreation.value = { id: agentId, submitted, revision: review.revision.value };
      void nextTick(() => dialog.value?.querySelector(".form-body")?.scrollTo({ top: 0 }));
      await checkCreation();
      return;
    }
    if (error instanceof ApiError && error.committed) {
      closeEditor();
      dispatchToast(error.message, "error");
      return;
    }
    if (editing.value) review.recordConflict(error);
    if (error instanceof ApiError && error.code === "ONBOARDING_PREVIEW_STALE") {
      clearVerification();
      onboardingStatus.value = "请重新测试连接";
      onboardingState.value = "error";
    }
    presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

function showCleanup(node: ManagedNode, forced: boolean): void {
  cleanupNode.value = node;
  cleanupForced.value = forced;
  cleanupDialog.value?.showModal();
}

function nodeTarget(node: ManagedNode): string {
  if (node.transport === "agent") return "Agent " + node.id;
  if (node.transport === "local") return "本机 " + node.name;
  return `SSH ${node.sshUser ? node.sshUser + "@" : ""}${node.sshHost}:${node.sshPort}`;
}

async function retire(force: boolean): Promise<void> {
  if (pending.value || conflict.value) return;
  const node = dashboard.value?.inventory.nodes.find((item) => item.id === editingId.value);
  if (!node || pending.value) return;
  if (!force) {
    if (!window.confirm(`删除节点 ${node.name}（${nodeTarget(node)}）？Birdbox 会先清空受管配置。删除完成后，请按页面提示清理节点上的接入设置。`)) return;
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
      ["源地址出口", (inventory.sourcePolicies ?? []).filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["Static", inventory.staticProtocols.filter((item) => item.nodeId === node.id).length],
      ["Direct", inventory.directProtocols.filter((item) => item.nodeId === node.id).length],
      ["Kernel", inventory.kernelProtocols.filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
      ["Pipe", (inventory.pipeProtocols ?? []).filter((item) => resourceExplicitlyScopesNode(item, node.id)).length],
    ].map(([label, count]) => `${label} ${count}`).join("、");
    if (!window.confirm(`强制删除 ${node.name}（${nodeTarget(node)}）？关联资源包括 ${counts}。多节点资源会移除此节点，关联邻接也会从库存移除。此操作不会下发或清理远端配置。`)) return;
    const confirmation = `强制删除 ${node.id}`;
    if (window.prompt(`请输入“${confirmation}”以确认：`) !== confirmation) return;
  }
  pending.value = true;
  try {
    await api(`/api/nodes/${encodeURIComponent(node.id)}${force ? "?force=true" : ""}`, {
      method: "DELETE", body: JSON.stringify({ inventoryRevision: review.revision.value ?? undefined }),
    });
    showCleanup(node, force);
    await refreshAfterWrite(force ? "节点已强制删除" : "节点已删除");
  } catch (error) {
    if (error instanceof ApiError && error.committed) {
      closeEditor();
      showCleanup(node, force);
    } else {
      review.recordConflict(error);
      if (error instanceof ApiError && error.unknownOutcome) {
        unconfirmedRemoval.value = true;
        setup.value = null;
        clearVerification();
        dispatchToast("节点删除结果未确认，请先核对最新库存和操作审计。", "error");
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
  unconfirmedCreation.value = null;
  clearVerification();
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="nodeDialog" ref="dialog" class="editor-dialog form-dialog node-form-dialog" aria-labelledby="nodeDialogTitle" @cancel.prevent="close">
    <form id="nodeForm" ref="form" novalidate :aria-busy="pending" @submit.prevent="save" @input="changed">
      <FormHeader title-id="nodeDialogTitle" icon="server" :title="editing ? '编辑受管节点' : '添加受管节点'" :busy="pending" @close="close">
        <template v-if="isAgent">Agent 主动连接主控，无需公网 SSH 地址</template>
        <template v-else-if="isSsh">通过 SSH 管理节点的 BIRD 配置</template>
        <template v-else>管理本机的 BIRD 配置</template>
      </FormHeader>
      <div class="form-body">
        <section v-if="unconfirmedCreation" class="node-onboarding" aria-label="节点添加结果待核对" aria-live="polite">
          <div class="node-onboarding-head"><strong>节点添加结果待核对</strong></div>
          <p>Agent {{ unconfirmedCreation.id }} · {{ unconfirmedCreation.submitted.name }}</p>
          <p role="status">{{ creationStatus }}</p>
          <p>请先核对节点列表和操作审计。保留当前 Agent，避免重复添加或重装。</p>
          <button class="secondary-button" type="button" :disabled="pending" @click="checkCreation">重新核对添加结果</button>
        </section>
        <div class="dialog-grid" :inert="pending || !!unconfirmedCreation || unconfirmedRemoval">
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
          <section v-if="!unconfirmedCreation && (!editing || isAgent || isSsh)" id="nodeOnboardingPanel" class="node-onboarding full-width">
            <div class="node-onboarding-head"><strong>{{ editing && canReinstall ? "重新安装" : "节点接入" }}</strong><span :class="onboardingState" role="status">{{ onboardingStatus }}</span></div>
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
              <button v-if="editing" id="reinstallNodeButton" class="secondary-button" type="button" :disabled="pending" @click="generateScript('reinstall')">生成重新安装脚本</button>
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
          <section v-if="editing && isSsh" id="nodeAgentUpgradePanel" class="node-onboarding full-width">
            <div class="node-onboarding-head"><strong>升级为 Agent 管理</strong><span :class="onboardingState">{{ onboardingStatus }}</span></div>
            <p v-if="legacy" class="dialog-note">升级前先按节点运维指南备份并拆分运行中的主配置。将受管协议放入同路径的 .agent.conf 片段，核对主配置中的 Include、device 协议和控制套接字。迁移期间请暂停 SSH 下发。</p>
            <p class="dialog-note">在目标节点执行升级脚本，确认 Agent 已连接后再切换。控制器会检查 BIRD 2 实例并重新下发配置。</p>
            <div class="node-onboarding-actions"><button class="secondary-button" type="button" :disabled="pending" @click="generateScript('upgrade')">生成升级脚本</button><button class="primary-button" type="button" :disabled="pending" @click="promoteToAgent">切换为 Agent</button></div>
          </section>
          <section v-if="editing && isAgent" id="nodeAgentSelfUpgradePanel" class="node-onboarding full-width">
            <div class="node-onboarding-head"><strong>Agent 版本</strong><span :class="agentStatus?.connected ? 'ready' : 'error'">{{ agentStatus?.connected ? `在线 · ${agentStatus.agentVersion}` : "未连接" }}</span></div>
            <p class="dialog-note">控制器会按节点架构下载当前发布版本，校验 SHA-256 后原子替换 Agent 并重启服务。节点现有 BIRD 配置不会改变。</p>
            <p v-if="agentStatus" class="node-agent-meta">{{ agentStatus.platform ?? "未知系统" }} · {{ agentStatus.architecture ?? "未知架构" }}<span v-if="agentStatus.hostname"> · {{ agentStatus.hostname }}</span></p>
            <div class="node-onboarding-actions"><button class="secondary-button" type="button" :disabled="pending || reading || waiting || !agentStatus?.connected" @click="upgradeAgent">{{ upgrading ? "正在升级 Agent" : "升级到当前版本" }}</button><button class="secondary-button compact-command" type="button" :disabled="pending || reading" @click="loadAgentStatus">刷新状态</button></div>
            <p v-if="agentUpgradeStatus" class="dialog-note" role="status" aria-live="polite">{{ agentUpgradeStatus }}</p>
          </section>
        </div>
        <p v-if="unconfirmedRemoval" role="alert" class="protocol-notice">节点删除结果未确认。请先核对最新库存和操作审计，保留节点上的服务、授权和配置。</p>
        <InventoryConflict v-if="conflict" direct-edit :conflict="conflict" @compare="review.compare" @accept="resolveConflict" />
      </div>
      <div class="dialog-actions form-footer">
        <div v-if="editing" id="nodeRetireActions" class="node-retire-actions">
          <button id="deleteNodeButton" class="text-danger-button" type="button" :disabled="pending || !!conflict" @click="retire(false)">删除节点</button>
          <details><summary>节点无法连接时删除</summary><button id="forceDeleteNodeButton" class="text-danger-button" type="button" :disabled="pending || !!conflict" @click="retire(true)">强制删除</button></details>
        </div>
        <span v-else-if="unconfirmedCreation" class="protocol-save-hint">添加结果待核对</span>
        <span v-else class="protocol-save-hint">{{ verified ? (onboardingPreviewId ? '连接测试已通过，请在 5 分钟内保存' : '连接测试已通过') : '通过连接测试后即可保存' }}</span>
        <button class="secondary-button" type="button" data-close="nodeDialog" :disabled="pending" @click="close">取消</button>
        <button id="saveNodeButton" class="primary-button" type="submit" :disabled="saveDisabled">{{ pending ? (editing ? "正在更新节点" : "正在添加节点") : "保存节点" }}</button>
      </div>
    </form>
  </dialog>

  <dialog id="nodeCleanupDialog" ref="cleanupDialog" aria-labelledby="nodeCleanupDialogTitle">
    <form method="dialog">
      <div class="dialog-head"><span class="dialog-icon managed">!</span><div><p class="eyebrow">需要人工清理</p><h2 id="nodeCleanupDialogTitle">{{ cleanupForced ? "节点已强制删除" : "节点已删除，仍需人工清理" }}</h2></div></div>
      <p v-if="cleanupNode" id="nodeCleanupTarget" class="dialog-note">
        {{ nodeTarget(cleanupNode) }} · 主配置 {{ cleanupNode.mainConfigPath }} · 生成配置 {{ cleanupNode.generatedConfigPath }} · Socket {{ cleanupNode.socketPath }}
      </p>
      <ul v-if="cleanupNode" class="cleanup-list">
        <li v-if="cleanupForced">强制删除只更新库存。请核对相关节点的邻接配置和系统路由规则。</li>
        <li v-if="cleanupNode.transport === 'agent'">停用该节点的 birdbox-agent 服务，清理它的环境文件和注册凭据。</li>
        <li v-if="cleanupNode.deploymentMode === 'include'">从主配置移除对应 include 行，执行 BIRD configure check，确认无误后重载并清理生成配置。</li>
        <li v-if="cleanupNode.transport === 'ssh'">核对 authorized_keys，移除仅供本控制器使用的公钥。</li>
        <li v-if="cleanupNode.transport === 'ssh' && cleanupNode.mainConfigPath === '/etc/bird.conf'">如曾为 OpenWrt 修改 /etc/init.d/bird，请核对管理组参数。</li>
        <li>重新纳管或复用主机前核对 BIRD 当前配置。</li>
      </ul>
      <div class="dialog-actions"><button class="primary-button" value="default">我已记录</button></div>
    </form>
  </dialog>
</template>
