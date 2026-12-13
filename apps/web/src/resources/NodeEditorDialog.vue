<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, toRaw } from "vue";

import type {
  AgentStatus,
  AgentStatusResponse,
  AgentUpgradeResponse,
  NodeMutationRequest,
  NodeMutationResponse,
  NodeSetupScriptResponse,
  NodeTestResponse,
} from "@birdbox/contracts/api";
import type { ManagedNode, RpkiSource } from "@birdbox/contracts/inventory";
import { resourceExplicitlyScopesNode } from "@birdbox/contracts/resource-scope";

import { useDashboardStore } from "../dashboard/dashboard-store";
import { api } from "../shared/api-client";
import { copyText } from "../shared/copy-text";
import { deploymentSummary } from "../shared/deployment";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";
import { loadDashboard } from "../dashboard/dashboard-store";

interface NodeDraft extends NodeMutationRequest {}
type NodeSystemPreset = "linux" | "openwrt";

const dialog = ref<HTMLDialogElement | null>(null);
const cleanupDialog = ref<HTMLDialogElement | null>(null);
const form = ref<HTMLFormElement | null>(null);
const editingId = ref<string | null>(null);
const pending = ref(false);
const verified = ref(false);
const onboardingStatus = ref("等待连接测试");
const onboardingState = ref("");
const setupScript = ref("");
const setupScriptUrl = ref("");
const includeLine = ref("");
const onboardingAgentId = ref<string | null>(null);
const agentStatus = ref<AgentStatus | null>(null);
const agentUpgradeStatus = ref("");
let agentUpgradePollTimer: number | null = null;
const cleanupNode = ref<ManagedNode | null>(null);
const cleanupForced = ref(false);
const systemPreset = ref<NodeSystemPreset>("linux");
const { dashboard } = useDashboardStore();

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
const saveDisabled = computed(() => pending.value || (!editing.value && !verified.value));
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
  verified.value = Boolean(node);
  onboardingStatus.value = node ? "已接入" : "等待连接测试";
  onboardingState.value = node ? "ready" : "";
  setupScript.value = "";
  setupScriptUrl.value = "";
  includeLine.value = "";
  onboardingAgentId.value = node?.id ?? null;
  agentStatus.value = null;
  agentUpgradeStatus.value = "";
  if (agentUpgradePollTimer !== null) {
    window.clearTimeout(agentUpgradePollTimer);
    agentUpgradePollTimer = null;
  }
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
  if (!dialog.value?.open) dialog.value?.showModal();
  if (node?.transport === "agent") void loadAgentStatus(node.id);
  void nextTick(() => document.querySelector<HTMLInputElement>("#nodeEditorName")?.focus());
}

async function loadAgentStatus(nodeId: string): Promise<void> {
  try {
    const result = await api<AgentStatusResponse>("/api/agent/status", { mutationWait: false });
    if (editingId.value === nodeId && isAgent.value) agentStatus.value = result.agents.find((item) => item.nodeId === nodeId) ?? null;
  } catch {
    if (editingId.value === nodeId && isAgent.value) agentStatus.value = null;
  }
}

function stopAgentUpgradePoll(): void {
  if (agentUpgradePollTimer !== null) {
    window.clearTimeout(agentUpgradePollTimer);
    agentUpgradePollTimer = null;
  }
}

function pollAgentUpgrade(nodeId: string, targetVersion: string, attempt = 0): void {
  stopAgentUpgradePoll();
  if (editingId.value !== nodeId || !isAgent.value) return;
  agentUpgradePollTimer = window.setTimeout(async () => {
    agentUpgradePollTimer = null;
    if (editingId.value !== nodeId || !isAgent.value) return;
    await loadAgentStatus(nodeId);
    if (agentStatus.value?.connected && agentStatus.value.agentVersion === targetVersion) {
      agentUpgradeStatus.value = `Agent 已重新上线，当前版本 ${targetVersion}`;
      dispatchToast("Agent 已重新上线", "success");
      return;
    }
    if (attempt >= 29) {
      agentUpgradeStatus.value = "升级任务已提交，但 Agent 尚未重新上线；请检查节点服务日志后手动刷新状态";
      return;
    }
    agentUpgradeStatus.value = `升级任务已提交，正在等待 Agent 重新上线（${attempt + 1}/30）`;
    pollAgentUpgrade(nodeId, targetVersion, attempt + 1);
  }, 2000);
}

function agentArchitecture(): string {
  const value = String(agentStatus.value?.architecture ?? "").toLowerCase();
  const mapped: Record<string, string> = {
    x64: "amd64", x86_64: "amd64", amd64: "amd64",
    aarch64: "arm64", arm64: "arm64", armv7l: "arm", armv7: "arm",
    arm: "arm", armv6l: "armv6", armv6: "armv6", armv5l: "armv5", armv5: "armv5",
    mips: "mips", mipsel: "mipsle", mipsle: "mipsle",
    mips64: "mips64", mips64le: "mips64le", riscv64: "riscv64",
  };
  return mapped[value] ?? "";
}

async function upgradeAgent(): Promise<void> {
  const nodeId = editingId.value;
  if (!nodeId || !isAgent.value || !form.value) return;
  if (!agentStatus.value?.connected) {
    dispatchToast("Agent 当前未连接，无法下发升级", "error");
    return;
  }
  pending.value = true;
  agentUpgradeStatus.value = "正在获取发布包校验值";
  try {
    const arch = agentArchitecture();
    if (!arch) throw new Error("Agent 上报的架构不受支持，请先升级或重新安装 Agent");
    agentUpgradeStatus.value = "正在下发升级任务，请等待 Agent 重启";
    const result = await api<AgentUpgradeResponse>(`/api/agent/nodes/${encodeURIComponent(nodeId)}/upgrade`, {
      method: "POST",
      timeoutMs: 650_000,
      body: JSON.stringify({}),
    });
    if (!result.ok) throw new Error(result.stderr || result.stdout || "Agent 升级失败");
    const targetVersion = String(result.result?.version ?? __BIRDBOX_VERSION__);
    agentUpgradeStatus.value = `升级任务完成，目标版本 ${targetVersion}；等待 Agent 重新注册`;
    dispatchToast("Agent 升级已完成，正在等待重新连接", "success");
    pollAgentUpgrade(nodeId, targetVersion);
  } catch (error) {
    agentUpgradeStatus.value = "升级失败";
    dispatchToast(error instanceof Error ? error.message : "Agent 升级失败", "error");
  } finally {
    pending.value = false;
  }
}

function close(): void {
  if (!pending.value) {
    stopAgentUpgradePoll();
    dialog.value?.close();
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
  if (editing.value) return;
  verified.value = false;
  onboardingStatus.value = "等待连接测试";
  onboardingState.value = "";
  setupScript.value = "";
  setupScriptUrl.value = "";
  includeLine.value = "";
}

async function generateScript(): Promise<void> {
  if (!form.value || !validateForm(form.value)) return;
  pending.value = true;
  onboardingStatus.value = "正在生成";
  onboardingState.value = "";
  try {
    const result = await api<NodeSetupScriptResponse>("/api/nodes/setup-script", {
      method: "POST",
      body: JSON.stringify(onboardingPayload()),
    });
    setupScript.value = result.script;
    setupScriptUrl.value = result.setupScriptUrl ?? "";
    includeLine.value = result.includeLine;
    onboardingAgentId.value = result.nodeId ?? onboardingAgentId.value;
    onboardingStatus.value = "脚本已生成";
  } catch (error) {
    onboardingStatus.value = "生成失败";
    onboardingState.value = "error";
    presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

async function generateAgentUpgradeScript(): Promise<void> {
  const nodeId = editingId.value;
  if (!nodeId || !form.value) return;
  pending.value = true;
  onboardingStatus.value = "正在生成 Agent 升级脚本";
  try {
    const result = await api<NodeSetupScriptResponse>(`/api/nodes/${encodeURIComponent(nodeId)}/agent-upgrade-script`, { method: "POST" });
    setupScript.value = result.script;
    setupScriptUrl.value = result.setupScriptUrl ?? "";
    includeLine.value = "Agent 将复用现有 BIRD 配置路径";
    onboardingStatus.value = "Agent 升级脚本已生成";
  } catch (error) {
    onboardingState.value = "error";
    presentFormError(form.value, error, fieldMappings);
  } finally { pending.value = false; }
}

async function generateReinstallScript(): Promise<void> {
  const nodeId = editingId.value;
  if (!nodeId || pending.value) return;
  pending.value = true;
  setupScript.value = "";
  setupScriptUrl.value = "";
  includeLine.value = "";
  onboardingStatus.value = "正在生成重新安装脚本";
  onboardingState.value = "";
  try {
    const result = await api<NodeSetupScriptResponse>(`/api/nodes/${encodeURIComponent(nodeId)}/reinstall-script`, {
      method: "POST",
    });
    setupScript.value = result.script;
    setupScriptUrl.value = result.setupScriptUrl ?? "";
    includeLine.value = result.includeLine;
    onboardingStatus.value = "重新安装脚本已生成";
    dispatchToast("重新安装脚本已生成，请在目标节点以 root 执行", "success");
  } catch (error) {
    onboardingStatus.value = "生成失败";
    onboardingState.value = "error";
    dispatchToast(error instanceof Error ? error.message : "生成重新安装脚本失败", "error");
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
    await loadDashboard(result.node.id);
    dialog.value?.close();
    dispatchToast("节点已切换为 Agent 管理", "success");
  } catch (error) { dispatchToast(error instanceof Error ? error.message : "切换 Agent 失败", "error"); }
  finally { pending.value = false; }
}

async function testConnection(): Promise<void> {
  if (!form.value || !validateForm(form.value)) return;
  pending.value = true;
  onboardingStatus.value = isAgent.value ? "正在检查 Agent 注册与 BIRD" : "正在检查 SSH、Include 与 BIRD";
  onboardingState.value = "";
  try {
    const result = await api<NodeTestResponse>("/api/nodes/test", {
      method: "POST",
      body: JSON.stringify(onboardingPayload()),
    });
    verified.value = true;
    onboardingStatus.value = `${result.runtime.version ?? "BIRD 2"} · 检查通过`;
    onboardingState.value = "ready";
    dispatchToast("节点接入检查通过", "success");
  } catch (error) {
    verified.value = false;
    onboardingStatus.value = "检查失败";
    onboardingState.value = "error";
    presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

async function copyScript(): Promise<void> {
  try {
    await copyText(setupScript.value);
    dispatchToast("完整准备脚本已复制", "success");
  } catch {
    dispatchToast("无法访问剪贴板，请手动选择脚本内容", "error");
  }
}

function directSetupCommand(): string {
  if (!setupScriptUrl.value) return setupScript.value;
  const url = JSON.stringify(setupScriptUrl.value);
  return `if command -v curl >/dev/null 2>&1; then curl -fsSL ${url} | sh; elif command -v wget >/dev/null 2>&1; then wget -qO- ${url} | sh; else echo '缺少 curl 或 wget' >&2; exit 1; fi`;
}

async function copyDirectSetupCommand(): Promise<void> {
  try {
    await copyText(directSetupCommand());
    dispatchToast("一键执行命令已复制", "success");
  } catch {
    dispatchToast("无法访问剪贴板，请手动选择一键执行命令", "error");
  }
}

async function save(): Promise<void> {
  if (!form.value || !validateForm(form.value)) return;
  if (!editing.value && !verified.value) {
    dispatchToast("请先完成节点连接测试", "error");
    return;
  }
  pending.value = true;
  try {
    const id = editingId.value;
    const result = await api<NodeMutationResponse>(id ? `/api/nodes/${encodeURIComponent(id)}` : "/api/nodes", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(onboardingPayload()),
    });
    await loadDashboard(result.node.id);
    dialog.value?.close();
    dispatchToast(id ? `节点已更新，${deploymentSummary(result.deployment)}` : "节点已添加", "success");
  } catch (error) {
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

async function retire(force: boolean): Promise<void> {
  const node = dashboard.value?.inventory.nodes.find((item) => item.id === editingId.value);
  if (!node) return;
  if (!force) {
    if (!window.confirm(`删除节点 ${node.name}？Birdbox 会先清空远端受管配置；控制器公钥和主配置中的 include 行仍需手动删除。`)) return;
  } else {
    const inventory = dashboard.value?.inventory;
    if (!inventory) return;
    const counts = [
      ["Sessions", inventory.sessions.filter((item) => item.nodeId === node.id).length],
      ["Peers", inventory.peers.filter((item) => item.nodeId === node.id).length],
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
    if (!window.confirm(`强制删除 ${node.name} (${node.sshHost}:${node.sshPort})？将处理关联资源：${counts}。多节点 Define/Function/Filter/RPKI 只会移除此节点的可用范围；操作不会清理远端配置。`)) return;
    const confirmation = `强制删除 ${node.id}`;
    if (window.prompt(`请输入“${confirmation}”以确认：`) !== confirmation) return;
  }
  pending.value = true;
  try {
    await api(`/api/nodes/${encodeURIComponent(node.id)}${force ? "?force=true" : ""}`, { method: "DELETE" });
    await loadDashboard();
    dialog.value?.close();
    showCleanup(node, force);
  } catch (error) {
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
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="nodeDialog" ref="dialog" class="editor-dialog" aria-labelledby="nodeDialogTitle" @cancel.prevent="close">
    <form id="nodeForm" ref="form" novalidate :aria-busy="pending" @submit.prevent="save" @input="changed">
      <div class="dialog-head"><span class="dialog-icon">N</span><div><p class="eyebrow">资产</p><h2 id="nodeDialogTitle">{{ editing ? "编辑受管节点" : "添加受管节点" }}</h2></div></div>
      <div class="dialog-grid">
        <div class="field full-width"><label for="nodeEditorName">节点名称</label><input id="nodeEditorName" v-model.trim="draft.name" maxlength="80" required></div>
        <template v-if="isSsh">
          <div id="sshHostField" class="field"><label for="nodeEditorSshHost">SSH 连接地址</label><input id="nodeEditorSshHost" v-model.trim="draft.sshHost" placeholder="公网地址或可解析主机名" required><small v-if="editing">可修改为公网地址；已有会话和 IGP 地址不会被自动改写。</small></div>
          <div class="field"><label for="nodeEditorSshUser">SSH 用户</label><input id="nodeEditorSshUser" v-model.trim="draft.sshUser" placeholder="birdbox" required :disabled="editing"></div>
          <div class="field"><label for="nodeEditorSshPort">SSH 端口</label><input id="nodeEditorSshPort" v-model.number="draft.sshPort" type="number" min="1" max="65535" required><small v-if="editing">可修改为公网 SSH 服务端口。</small></div>
        </template>
        <div v-if="isAgent" class="field full-width"><div class="node-rpki-warning"><strong>Agent 模式</strong><p>{{ editing ? "节点主动连接主控。系统重装或迁移后，使用下方“重新安装”恢复接入，无需删除节点。" : "节点将主动连接主控，不需要公网 SSH 地址。请生成脚本，在目标节点以 root 执行并等待 Agent 注册后再测试连接。" }}</p></div></div>
        <div class="field"><label for="nodeEditorRouterId">Router ID</label><input id="nodeEditorRouterId" v-model.trim="draft.routerId" required></div>
        <div class="field"><label for="nodeEditorIgpAddress">IGP 地址（BGP 建邻）</label><input id="nodeEditorIgpAddress" v-model.trim="draft.igpAddress" placeholder="例如 10.0.0.1 或 2001:db8::1"><small>新建 iBGP/eBGP 会话会使用此地址；留空时需要在会话中手动选择本地地址。</small></div>
        <div class="field"><label for="nodeEditorPort">默认会话端口</label><input id="nodeEditorPort" v-model.number="draft.listenPort" type="number" min="1" max="65535" required></div>
        <details id="nodeBirdPaths" class="node-path-settings full-width" :open="!editing || draft.deploymentMode === 'include'">
          <summary>系统 BIRD 路径</summary>
          <div class="dialog-grid node-path-grid">
            <div v-if="!editing" class="field full-width"><span class="field-label">系统预设</span><div class="segmented-control" role="radiogroup" aria-label="节点系统预设"><label><input :checked="systemPreset === 'linux'" type="radio" name="nodeSystemPreset" value="linux" @change="applySystemPreset('linux')"><span>Linux</span></label><label><input :checked="systemPreset === 'openwrt'" type="radio" name="nodeSystemPreset" value="openwrt" @change="applySystemPreset('openwrt')"><span>OpenWrt</span></label></div></div>
            <div class="field full-width"><label for="nodeEditorMainConfigPath">主配置</label><input id="nodeEditorMainConfigPath" v-model.trim="draft.mainConfigPath" required :disabled="editing"></div>
            <div class="field full-width"><label for="nodeEditorGeneratedConfigPath">生成配置</label><input id="nodeEditorGeneratedConfigPath" v-model.trim="draft.generatedConfigPath" required :disabled="editing"></div>
            <div class="field full-width"><label for="nodeEditorSocketPath">控制 Socket</label><input id="nodeEditorSocketPath" v-model.trim="draft.socketPath" required :disabled="editing"></div>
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
        <section v-if="!editing || isAgent || isSsh" id="nodeOnboardingPanel" class="node-onboarding full-width">
          <div class="node-onboarding-head"><strong>{{ editing ? "重新安装" : "节点接入" }}</strong><span :class="onboardingState" role="status">{{ onboardingStatus }}</span></div>
          <template v-if="editing">
            <p class="dialog-note">① 生成脚本，在重装或迁移后的节点以 root 执行。脚本沿用已保存的节点身份和 BIRD 路径；请先安装并启动 BIRD 2。</p>
            <p v-if="isAgent" class="dialog-note">可以随时重新获取脚本，原 Agent 凭据继续有效。迁移时请停止旧主机上的 Agent，避免两台主机同时使用同一节点身份。</p>
            <p class="dialog-note">② 执行成功后测试连接。③ 点击“保存节点”，预检并重新下发已有配置。节点、会话、策略及 OSPF 配置均会保留；生成脚本不会自动下发这些配置。</p>
            <p v-if="isSsh" class="dialog-note">迁移后可修改上方 SSH 地址和端口，再测试连接并保存；会话地址和 IGP 地址需自行核对。</p>
          </template>
          <div class="node-onboarding-actions">
            <button v-if="editing" id="reinstallNodeButton" class="secondary-button" type="button" :disabled="pending" @click="generateReinstallScript">生成重新安装脚本</button>
            <button v-else id="generateNodeSetupButton" class="secondary-button" type="button" :disabled="pending" @click="generateScript">{{ pending && onboardingStatus === "正在生成" ? "正在生成" : "生成准备脚本" }}</button>
            <button id="testNodeConnectionButton" class="secondary-button" type="button" :disabled="pending" @click="testConnection">测试连接</button>
          </div>
          <div v-if="setupScript" id="nodeSetupGuide" class="node-setup-guide">
            <div class="setup-command"><div class="setup-guide-heading"><span>直接粘贴到目标节点 Shell（URL 15 分钟内有效，最多下载 3 次）</span><button id="copyNodeSetupCommandButton" class="compact-command" type="button" @click="copyDirectSetupCommand">复制执行命令</button></div><code id="nodeSetupCommand">{{ directSetupCommand() }}</code></div>
            <div class="setup-guide-heading"><span>完整脚本（离线执行）</span><button id="copyNodeSetupButton" class="compact-command" type="button" @click="copyScript">复制完整脚本</button></div>
            <pre id="nodeSetupScript">{{ setupScript }}</pre>
            <div class="setup-include"><span>脚本将自动写入主配置</span><code id="nodeIncludeLine">{{ includeLine }}</code></div>
          </div>
        </section>
        <section v-if="editing && isSsh" id="nodeAgentUpgradePanel" class="node-onboarding full-width">
          <div class="node-onboarding-head"><strong>升级为 Agent 管理</strong><span :class="onboardingState">{{ onboardingStatus }}</span></div>
          <p class="dialog-note">先生成并在节点上执行升级脚本，确认 Agent 已连接后，再点击切换。旧 SSH 配置在切换前不会改变。</p>
          <div class="node-onboarding-actions"><button class="secondary-button" type="button" :disabled="pending" @click="generateAgentUpgradeScript">生成升级脚本</button><button class="primary-button" type="button" :disabled="pending" @click="promoteToAgent">切换为 Agent</button></div>
        </section>
        <section v-if="editing && isAgent" id="nodeAgentSelfUpgradePanel" class="node-onboarding full-width">
          <div class="node-onboarding-head"><strong>Agent 版本</strong><span :class="agentStatus?.connected ? 'ready' : 'error'">{{ agentStatus?.connected ? `在线 · ${agentStatus.agentVersion}` : "未连接" }}</span></div>
          <p class="dialog-note">控制器会按节点架构下载当前发布版本，校验 SHA-256 后原子替换 Agent 并重启服务。节点现有 BIRD 配置不会改变。</p>
          <p v-if="agentStatus" class="node-agent-meta">{{ agentStatus.platform ?? "未知系统" }} · {{ agentStatus.architecture ?? "未知架构" }}<span v-if="agentStatus.hostname"> · {{ agentStatus.hostname }}</span></p>
          <div class="node-onboarding-actions"><button class="secondary-button" type="button" :disabled="pending || !agentStatus?.connected" @click="upgradeAgent">{{ pending ? "正在升级 Agent" : "升级到当前版本" }}</button><button class="compact-command" type="button" :disabled="pending" @click="editingId && loadAgentStatus(editingId)">刷新状态</button></div>
          <p v-if="agentUpgradeStatus" class="dialog-note" role="status" aria-live="polite">{{ agentUpgradeStatus }}</p>
        </section>
      </div>
      <div class="dialog-actions split-actions">
        <div v-if="editing" id="nodeRetireActions" class="node-retire-actions">
          <button id="deleteNodeButton" class="text-danger-button" type="button" :disabled="pending" @click="retire(false)">删除节点</button>
          <details><summary>节点无法连接时删除</summary><button id="forceDeleteNodeButton" class="text-danger-button" type="button" :disabled="pending" @click="retire(true)">强制删除</button></details>
        </div>
        <span></span>
        <button class="secondary-button" type="button" data-close="nodeDialog" :disabled="pending" @click="close">取消</button>
        <button id="saveNodeButton" class="primary-button" type="submit" :disabled="saveDisabled">{{ pending ? (editing ? "正在更新节点" : "正在添加节点") : "保存节点" }}</button>
      </div>
    </form>
  </dialog>

  <dialog id="nodeCleanupDialog" ref="cleanupDialog" aria-labelledby="nodeCleanupDialogTitle">
    <form method="dialog">
      <div class="dialog-head"><span class="dialog-icon managed">!</span><div><p class="eyebrow">需要人工清理</p><h2 id="nodeCleanupDialogTitle">{{ cleanupForced ? "节点已强制删除" : "节点已删除，仍需人工清理" }}</h2></div></div>
      <p id="nodeCleanupTarget" class="dialog-note">SSH {{ cleanupNode?.sshUser ? `${cleanupNode.sshUser}@` : "" }}{{ cleanupNode?.sshHost }}:{{ cleanupNode?.sshPort }} · 主配置 {{ cleanupNode?.mainConfigPath }} · 生成配置 {{ cleanupNode?.generatedConfigPath }} · Socket {{ cleanupNode?.socketPath }}</p>
      <ul class="cleanup-list"><li>先从主配置移除 include 行并执行 BIRD configure check/configure</li><li>再删除远端生成配置，最后从 authorized_keys 删除控制器公钥</li><li v-if="cleanupNode?.mainConfigPath === '/etc/bird.conf'">OpenWrt 节点还需移除 /etc/init.d/bird 启动命令中的 Birdbox 管理组参数并重启 BIRD</li><li>重新纳管或复用主机前核对 BIRD 当前配置</li></ul>
      <div class="dialog-actions"><button class="primary-button" value="default">我已记录</button></div>
    </form>
  </dialog>
</template>
