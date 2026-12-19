<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";

import type { AuthStatusResponse } from "@birdbox/contracts/auth";

import AccountSessions from "../account-sessions/AccountSessions.vue";
import AuthView from "../auth/AuthView.vue";
import DashboardOverview from "../dashboard/DashboardOverview.vue";
import DashboardRuntime from "../dashboard/DashboardRuntime.vue";
import RouteDetailsDialog from "../dashboard/RouteDetailsDialog.vue";
import ProtocolDetailsDialog from "../dashboard/ProtocolDetailsDialog.vue";
import RoutePathDialog from "../dashboard/RoutePathDialog.vue";
import SessionControlButton from "../dashboard/SessionControlButton.vue";
import { clearDashboard, loadDashboard, refreshDashboardRuntime, useDashboardStore } from "../dashboard/dashboard-store";
import ResourceWorkspace from "../resources/ResourceWorkspace.vue";
import SessionEditor from "../sessions/SessionEditor.vue";
import { confirmLeaveSession, useSessionStore } from "../sessions/session-store";
import IbgpWorkspace from "../ibgp/IbgpWorkspace.vue";
import OspfWorkspace from "../ospf/OspfWorkspace.vue";
import { api, invalidateApiSession } from "../shared/api-client";
import type { MutationStartEventDetail, ResourceWorkspaceTarget, ToastType } from "../shared/events";
import type { MutationWaitPresentation } from "../shared/interaction-state";

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
}

const THEME_STORAGE_KEY = "birdbox-theme";
const RUNTIME_REFRESH_INTERVAL_MS = 3_000;
const authenticated = ref(false);
const ibgpWorkspace = ref<InstanceType<typeof IbgpWorkspace> | null>(null);
const ospfWorkspace = ref<InstanceType<typeof OspfWorkspace> | null>(null);
type Workspace = "sessionWorkspace" | "resourceWorkspace" | "ibgpWorkspace" | "ospfWorkspace";
const activeWorkspace = ref<Workspace>("sessionWorkspace");
const openedWorkspaces = reactive(new Set<Workspace>());
const accountDialog = ref<HTMLDialogElement | null>(null);
const ospfWarningDialog = ref<HTMLDialogElement | null>(null);
const passwordForm = ref<HTMLFormElement | null>(null);
const mutationDialog = ref<HTMLDialogElement | null>(null);
const currentPassword = ref("");
const newPassword = ref("");
const newPasswordConfirmation = ref("");
const passwordError = ref("");
const passwordPending = ref(false);
const ospfWarningAcknowledged = ref(false);
const dashboardError = ref(false);
const recoveryState = ref<"idle" | "pending" | "failed">("idle");
const theme = ref<"light" | "dark">("light");
const toasts = ref<ToastItem[]>([]);
const mutations = reactive(new Map<number, MutationWaitPresentation>());
const { dashboard, loading } = useDashboardStore();
let toastSequence = 0;
let sessionGeneration = 0;
let authMonitorTimer: number | null = null;
let runtimeMonitorTimer: number | null = null;
let reconciliationTimer: number | null = null;
let systemThemeQuery: MediaQueryList | null = null;

const mutationPresentation = computed(() => [...mutations.values()].at(-1) ?? null);
const globalHealth = computed(() => {
  if (recoveryState.value !== "idle") {
    return {
      status: recoveryState.value === "failed" ? "error" : "warning",
      text: recoveryState.value === "failed" ? "部署恢复失败，正在重试" : "正在恢复中，请等待",
    };
  }
  if (dashboardError.value) return { status: "error", text: "控制器异常" };
  if (!dashboard.value) return { status: "", text: "正在连接" };
  const health = dashboard.value.health;
  return { status: health.status, text: `${health.onlineNodes}个节点在线，${health.normalSessions}个会话正常` };
});
const globalHealthDetails = computed(() => {
  if (recoveryState.value !== "idle") {
    return [recoveryState.value === "failed"
      ? "上一次部署未完成，控制器正在重试恢复；恢复完成前不会接受新的变更。"
      : "控制器正在恢复上一次未完成的部署，新的变更暂时锁定。"];
  }
  if (dashboardError.value) return ["控制器请求失败，请检查 Birdbox 服务日志和网络连接。"];
  const health = dashboard.value?.health;
  if (!health) return ["正在获取受管节点状态…"];
  const details = health.nodeStatuses?.map((node) => {
    if (node.status === "error") {
      const reason = node.error || (!node.reachable ? "SSH 不可达" : "BIRD 未运行");
      return `${node.name}：异常 · ${reason}`;
    }
    if (node.status === "warning") {
      return `${node.name}：在线，但 ${node.activeSessions - node.normalSessions} 个会话异常（${node.normalSessions}/${node.activeSessions} 正常）`;
    }
    return `${node.name}：在线${node.version ? ` · ${node.version}` : ""}`;
  });
  return details?.length ? details : [health.status === "ready" ? "所有受管节点和会话状态正常。" : globalHealth.value.text];
});
const themeActionLabel = computed(() => theme.value === "dark" ? "切换到白色模式" : "切换到暗色模式");

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function storedTheme(): "light" | "dark" | null {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

function applyTheme(next: "light" | "dark", persist = false): void {
  theme.value = next;
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable in restricted browser contexts.
    }
  }
  void nextTick(() => {
    document.querySelectorAll<HTMLButtonElement>("[data-theme-toggle]").forEach((button) => {
      const label = next === "dark" ? "切换到白色模式" : "切换到暗色模式";
      button.title = label;
      button.setAttribute("aria-label", label);
      const icon = button.querySelector("span");
      if (icon) icon.textContent = next === "dark" ? "☀" : "☾";
    });
  });
}

function toggleTheme(): void {
  applyTheme(theme.value === "dark" ? "light" : "dark", true);
}

function handleDelegatedThemeToggle(event: MouseEvent): void {
  if ((event.target as Element | null)?.closest("[data-theme-toggle]")) toggleTheme();
}

function followSystemTheme(event: MediaQueryListEvent): void {
  if (!storedTheme()) applyTheme(event.matches ? "dark" : "light");
}

function toast(message: string, type: ToastType = ""): void {
  const item = { id: ++toastSequence, message, type };
  toasts.value.push(item);
  window.setTimeout(() => {
    toasts.value = toasts.value.filter((candidate) => candidate.id !== item.id);
  }, 4300);
}

async function refresh(nodeId = dashboard.value?.node?.id ?? null, peerId = dashboard.value?.selectedPeer?.id ?? null): Promise<boolean> {
  if (!authenticated.value) return false;
  try {
    if (!await loadDashboard(nodeId, peerId)) return false;
    dashboardError.value = false;
    return true;
  } catch (error) {
    dashboardError.value = true;
    toast(errorText(error, "无法加载控制器状态"), "error");
    return false;
  }
}

async function refreshControllerHealth(): Promise<void> {
  try {
    const health = await api<{ recovery?: "idle" | "pending" | "failed" }>("/api/health");
    recoveryState.value = health.recovery ?? "idle";
  } catch {
    // Dashboard and authentication monitors present connectivity errors.
  }
}

function stopAuthMonitor(): void {
  if (authMonitorTimer !== null) window.clearTimeout(authMonitorTimer);
  authMonitorTimer = null;
}

function stopRuntimeMonitor(): void {
  if (runtimeMonitorTimer !== null) window.clearInterval(runtimeMonitorTimer);
  runtimeMonitorTimer = null;
}

function refreshRuntimeInBackground(): void {
  if (!authenticated.value || document.hidden || loading.value || mutations.size) return;
  void refreshDashboardRuntime().catch(() => {
    // Background polling is best effort; explicit refresh surfaces connectivity errors.
  });
}

function startRuntimeMonitor(): void {
  stopRuntimeMonitor();
  runtimeMonitorTimer = window.setInterval(refreshRuntimeInBackground, RUNTIME_REFRESH_INTERVAL_MS);
}

function handleVisibilityChange(): void {
  if (!document.hidden) refreshRuntimeInBackground();
}

function showAuthentication(status: Pick<AuthStatusResponse, "configured" | "setupTokenRequired"> = { configured: true }): void {
  ++sessionGeneration;
  invalidateApiSession();
  stopAuthMonitor();
  stopRuntimeMonitor();
  if (reconciliationTimer !== null) window.clearTimeout(reconciliationTimer);
  reconciliationTimer = null;
  authenticated.value = false;
  activeWorkspace.value = "sessionWorkspace";
  openedWorkspaces.clear();
  ospfWarningAcknowledged.value = false;
  clearPasswordForm();
  toasts.value = [];
  recoveryState.value = "idle";
  dashboardError.value = false;
  clearDashboard();
  useSessionStore().resetDraft();
  mutations.clear();
  if (mutationDialog.value?.open) mutationDialog.value.close();
  document.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach((item) => item.close());
  document.body.classList.add("auth-active");
  window.dispatchEvent(new CustomEvent("birdbox:auth-show", {
    detail: { configured: status.configured, authenticated: false, username: "admin", setupTokenRequired: status.setupTokenRequired },
  }));
}

function scheduleAuthCheck(generation: number): void {
  stopAuthMonitor();
  authMonitorTimer = window.setTimeout(async () => {
    try {
      const status = await api<AuthStatusResponse>("/api/auth/status");
      if (generation !== sessionGeneration) return;
      if (!status.authenticated) return showAuthentication(status);
      await refreshControllerHealth();
    } catch {
      // Dashboard requests surface connectivity failures without ejecting the user.
    } finally {
      if (generation === sessionGeneration) scheduleAuthCheck(generation);
    }
  }, 15_000);
}

async function showApplication(): Promise<void> {
  if (authenticated.value) return;
  const generation = ++sessionGeneration;
  authenticated.value = true;
  document.body.classList.remove("auth-active");
  window.dispatchEvent(new CustomEvent("birdbox:app-ready"));
  scheduleAuthCheck(generation);
  void refreshControllerHealth();
  await refresh(null, null);
  if (generation === sessionGeneration) startRuntimeMonitor();
}

async function logout(): Promise<void> {
  if (!confirmLeaveSession() || ibgpWorkspace.value?.confirmLeave(true) === false
    || ospfWorkspace.value?.confirmLogout() === false) return;
  try {
    await api("/api/auth/logout", { method: "POST" });
    showAuthentication();
  } catch (error) {
    if (authenticated.value) toast(errorText(error, "退出失败，请重试"), "error");
  }
}

function activateWorkspace(workspace: Workspace, resourceTarget: ResourceWorkspaceTarget | null = null): void {
  if (!authenticated.value) return;
  if (workspace === "ospfWorkspace" && !ospfWarningAcknowledged.value) {
    if (!ospfWarningDialog.value?.open) ospfWarningDialog.value?.showModal();
    return;
  }
  if (activeWorkspace.value === "ibgpWorkspace" && workspace !== "ibgpWorkspace" && ibgpWorkspace.value?.confirmLeave() === false) return;
  if (activeWorkspace.value === "sessionWorkspace" && workspace !== "sessionWorkspace") {
    if (!confirmLeaveSession()) return;
    useSessionStore().resetDraft();
  }
  openedWorkspaces.add(workspace);
  activeWorkspace.value = workspace;
  if (!resourceTarget) return;
  window.dispatchEvent(new CustomEvent("birdbox:resource-tab-select", { detail: { target: resourceTarget } }));
  void nextTick(() => {
    const section = document.querySelector<HTMLElement>(`#resource-${resourceTarget}`);
    section?.scrollIntoView({ behavior: "smooth", block: "start" });
    section?.classList.add("resource-highlight");
    window.setTimeout(() => section?.classList.remove("resource-highlight"), 1200);
  });
}

function confirmOspfWarning(): void {
  ospfWarningAcknowledged.value = true;
  ospfWarningDialog.value?.close();
  activateWorkspace("ospfWorkspace");
}

function closeOspfWarning(): void {
  ospfWarningDialog.value?.close();
}

function moveWorkspaceTab(event: KeyboardEvent, current: number): void {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? 3 : (current + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) + 4) % 4;
  const workspace = next === 0 ? "sessionWorkspace" : next === 1 ? "ibgpWorkspace" : next === 2 ? "ospfWorkspace" : "resourceWorkspace";
  activateWorkspace(workspace);
  void nextTick(() => document.querySelector<HTMLButtonElement>(`[data-workspace="${workspace}"]`)?.focus());
}

function clearPasswordForm(): void {
  currentPassword.value = "";
  newPassword.value = "";
  newPasswordConfirmation.value = "";
  passwordError.value = "";
}

function openAccountSettings(): void {
  clearPasswordForm();
  accountDialog.value?.showModal();
  window.dispatchEvent(new CustomEvent("birdbox:account-sessions-open"));
  void nextTick(() => document.querySelector<HTMLInputElement>("#currentPassword")?.focus());
}

function closeAccountSettings(): void {
  if (passwordPending.value) return;
  accountDialog.value?.close();
  clearPasswordForm();
}

async function changePassword(): Promise<void> {
  const form = passwordForm.value;
  if (!form || !form.reportValidity()) return;
  if (newPassword.value !== newPasswordConfirmation.value) {
    passwordError.value = "两次输入的新密码不一致";
    document.querySelector<HTMLInputElement>("#newPasswordConfirmation")?.focus();
    return;
  }
  passwordPending.value = true;
  passwordError.value = "";
  try {
    await api("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({
        currentPassword: currentPassword.value,
        password: newPassword.value,
        confirmation: newPasswordConfirmation.value,
      }),
    });
    accountDialog.value?.close();
    clearPasswordForm();
    toast("管理密码已更新，其他登录会话已注销", "success");
  } catch (error) {
    passwordError.value = errorText(error, "管理密码更新失败");
  } finally {
    passwordPending.value = false;
  }
}

function handleToast(event: CustomEvent<{ message: string; type?: ToastType }>): void {
  if (typeof event.detail?.message === "string") toast(event.detail.message, event.detail.type ?? "");
}

function handleMutationStart(event: CustomEvent<MutationStartEventDetail>): void {
  mutations.set(event.detail.requestId, event.detail.presentation);
  if (!mutationDialog.value?.open) mutationDialog.value?.showModal();
}

function handleMutationEnd(event: CustomEvent<{ requestId: number }>): void {
  mutations.delete(event.detail.requestId);
  if (!mutations.size && mutationDialog.value?.open) mutationDialog.value.close();
}

function handleReconciliation(event: CustomEvent<{ path: string; method: string }>): void {
  if (event.detail.path === "/api/sessions/apply") return;
  if (reconciliationTimer !== null) window.clearTimeout(reconciliationTimer);
  reconciliationTimer = window.setTimeout(async () => {
    reconciliationTimer = null;
    if (await refresh()) toast(event.type === "birdbox:deployment-committed"
      ? "配置已提交，已刷新库存。部署收尾仍在重试。"
      : "请求结果未知，已刷新库存和节点状态");
  }, 0);
}

function handleWorkspaceResourceOpen(event: CustomEvent<{ target: ResourceWorkspaceTarget }>): void {
  activateWorkspace("resourceWorkspace", event.detail.target);
}

function handleDashboardSelection(event: CustomEvent<{ nodeId: string | null; peerId: string | null }>): void {
  const { nodeId, peerId } = event.detail;
  if ((nodeId !== dashboard.value?.node?.id || peerId !== dashboard.value?.selectedPeer?.id) && !confirmLeaveSession()) return;
  void refresh(event.detail.nodeId, event.detail.peerId);
}

function handleAuthRequired(): void {
  showAuthentication({ configured: true });
}

onMounted(() => {
  const currentTheme = document.documentElement.dataset.theme;
  theme.value = currentTheme === "dark" ? "dark" : currentTheme === "light" ? "light" : (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(theme.value);
  systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
  systemThemeQuery.addEventListener("change", followSystemTheme);
  document.addEventListener("click", handleDelegatedThemeToggle);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("birdbox:authenticated", showApplication);
  window.addEventListener("birdbox:auth-required", handleAuthRequired);
  window.addEventListener("birdbox:toast", handleToast);
  window.addEventListener("birdbox:mutation-start", handleMutationStart);
  window.addEventListener("birdbox:mutation-end", handleMutationEnd);
  window.addEventListener("birdbox:unknown-mutation-outcome", handleReconciliation);
  window.addEventListener("birdbox:deployment-committed", handleReconciliation);
  window.addEventListener("birdbox:workspace-resource-open", handleWorkspaceResourceOpen);
  window.addEventListener("birdbox:dashboard-selection", handleDashboardSelection);
});

onBeforeUnmount(() => {
  ++sessionGeneration;
  invalidateApiSession();
  stopAuthMonitor();
  stopRuntimeMonitor();
  if (reconciliationTimer !== null) window.clearTimeout(reconciliationTimer);
  systemThemeQuery?.removeEventListener("change", followSystemTheme);
  document.removeEventListener("click", handleDelegatedThemeToggle);
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  window.removeEventListener("birdbox:authenticated", showApplication);
  window.removeEventListener("birdbox:auth-required", handleAuthRequired);
  window.removeEventListener("birdbox:toast", handleToast);
  window.removeEventListener("birdbox:mutation-start", handleMutationStart);
  window.removeEventListener("birdbox:mutation-end", handleMutationEnd);
  window.removeEventListener("birdbox:unknown-mutation-outcome", handleReconciliation);
  window.removeEventListener("birdbox:deployment-committed", handleReconciliation);
  window.removeEventListener("birdbox:workspace-resource-open", handleWorkspaceResourceOpen);
  window.removeEventListener("birdbox:dashboard-selection", handleDashboardSelection);
});
</script>

<template>
  <AuthView />

  <header v-if="authenticated" id="appHeader" class="app-header">
    <div class="brand-block"><div class="brand-mark" aria-hidden="true">B</div><div><h1>Birdbox</h1><p>BIRD 2 控制台</p></div></div>
    <div class="header-actions">
      <div class="global-state-wrap">
        <span id="globalState" class="global-state" :class="globalHealth.status" :title="globalHealthDetails.join('\n')" :aria-label="globalHealth.text" aria-describedby="globalStateTooltip" tabindex="0"><i></i>{{ globalHealth.text }}</span>
        <div id="globalStateTooltip" class="global-state-tooltip" role="tooltip">
          <strong>节点状态详情</strong>
          <span v-for="detail in globalHealthDetails" :key="detail">{{ detail }}</span>
        </div>
      </div>
      <button id="themeToggle" class="icon-button theme-toggle" type="button" :title="themeActionLabel" :aria-label="themeActionLabel" @click="toggleTheme"><span aria-hidden="true">{{ theme === "dark" ? "☀" : "☾" }}</span></button>
      <button id="accountButton" class="header-command" type="button" @click="openAccountSettings">设置</button>
      <button id="logoutButton" class="header-command" type="button" @click="logout">退出</button>
      <button id="refreshButton" class="icon-button" :class="{ loading }" type="button" title="刷新状态" aria-label="刷新状态" :aria-busy="loading" :disabled="loading" @click="refresh()">↻</button>
    </div>
  </header>

  <main v-if="authenticated" id="appMain">
    <nav class="workspace-tabs" role="tablist" aria-label="Birdbox 工作区">
      <button id="sessionWorkspaceTab" class="workspace-tab" :class="{ active: activeWorkspace === 'sessionWorkspace' }" type="button" role="tab" :aria-selected="activeWorkspace === 'sessionWorkspace'" aria-controls="sessionWorkspace" data-workspace="sessionWorkspace" :tabindex="activeWorkspace === 'sessionWorkspace' ? 0 : -1" @click="activateWorkspace('sessionWorkspace')" @keydown="moveWorkspaceTab($event, 0)">eBGP 管理</button>
      <button id="ibgpWorkspaceTab" class="workspace-tab" :class="{ active: activeWorkspace === 'ibgpWorkspace' }" type="button" role="tab" :aria-selected="activeWorkspace === 'ibgpWorkspace'" aria-controls="ibgpWorkspace" data-workspace="ibgpWorkspace" :tabindex="activeWorkspace === 'ibgpWorkspace' ? 0 : -1" @click="activateWorkspace('ibgpWorkspace')" @keydown="moveWorkspaceTab($event, 1)">iBGP 管理</button>
      <button id="ospfWorkspaceTab" class="workspace-tab" :class="{ active: activeWorkspace === 'ospfWorkspace' }" type="button" role="tab" :aria-selected="activeWorkspace === 'ospfWorkspace'" aria-controls="ospfWorkspace" data-workspace="ospfWorkspace" :tabindex="activeWorkspace === 'ospfWorkspace' ? 0 : -1" @click="activateWorkspace('ospfWorkspace')" @keydown="moveWorkspaceTab($event, 2)">OSPF 管理</button>
      <button id="resourceWorkspaceTab" class="workspace-tab" :class="{ active: activeWorkspace === 'resourceWorkspace' }" type="button" role="tab" :aria-selected="activeWorkspace === 'resourceWorkspace'" aria-controls="resourceWorkspace" data-workspace="resourceWorkspace" :tabindex="activeWorkspace === 'resourceWorkspace' ? 0 : -1" @click="activateWorkspace('resourceWorkspace')" @keydown="moveWorkspaceTab($event, 3)">资源管理</button>
    </nav>

    <div id="sessionWorkspace" class="workspace-panel" role="tabpanel" aria-labelledby="sessionWorkspaceTab" :hidden="activeWorkspace !== 'sessionWorkspace'">
      <div id="dashboardOverviewApp" class="dashboard-overview-host"><DashboardOverview /></div>
      <div class="workspace-grid session-workspace-grid" :class="{ 'single-column': !dashboard?.node }">
        <div id="sessionEditorApp"><SessionEditor /></div>
        <section v-if="dashboard?.node" class="inspect-section" aria-labelledby="inspectTitle">
          <div class="section-heading compact"><div><p class="eyebrow">运行详情</p><h2 id="inspectTitle">节点会话</h2></div><div id="sessionControlApp"><SessionControlButton /></div></div>
          <div id="dashboardRuntimeApp"><DashboardRuntime /></div>
        </section>
      </div>
    </div>

    <section id="ibgpWorkspace" class="workspace-panel ibgp-workspace-panel" role="tabpanel" aria-labelledby="ibgpWorkspaceTab" :hidden="activeWorkspace !== 'ibgpWorkspace'">
      <IbgpWorkspace v-if="openedWorkspaces.has('ibgpWorkspace')" ref="ibgpWorkspace" :active="activeWorkspace === 'ibgpWorkspace'" />
    </section>
    <section id="ospfWorkspace" class="workspace-panel ospf-workspace-panel" role="tabpanel" aria-labelledby="ospfWorkspaceTab" :hidden="activeWorkspace !== 'ospfWorkspace'">
      <OspfWorkspace v-if="openedWorkspaces.has('ospfWorkspace')" ref="ospfWorkspace" :active="activeWorkspace === 'ospfWorkspace'" />
    </section>
    <section id="resourceWorkspace" class="workspace-panel resource-workspace" role="tabpanel" aria-labelledby="resourceWorkspaceTab" :hidden="activeWorkspace !== 'resourceWorkspace'">
      <div id="resourceWorkspaceApp"><ResourceWorkspace /></div>
    </section>
  </main>

  <div id="operationStatus" class="visually-hidden" role="status" aria-live="polite">{{ mutationPresentation?.title ?? "" }}</div>
  <div id="toastRegion" class="toast-region" aria-live="assertive"><div v-for="item in toasts" :key="item.id" class="toast" :class="item.type">{{ item.message }}</div></div>
  <div v-if="authenticated" id="routeDetailsApp"><RouteDetailsDialog /></div>
  <div v-if="authenticated" id="protocolDetailsApp"><ProtocolDetailsDialog /></div>
  <div v-if="authenticated" id="routePathApp"><RoutePathDialog /></div>

  <dialog id="mutationWaitDialog" ref="mutationDialog" class="mutation-wait-dialog" aria-labelledby="mutationWaitTitle" aria-describedby="mutationWaitDetail" @cancel.prevent>
    <div class="mutation-wait-content" role="status" aria-live="polite" aria-atomic="true"><span class="mutation-wait-spinner" aria-hidden="true"></span><div class="mutation-wait-copy"><strong id="mutationWaitTitle">{{ mutationPresentation?.title ?? "正在处理变更" }}</strong><span id="mutationWaitDetail">{{ mutationPresentation?.detail ?? "正在变更，请等待节点返回结果" }}</span></div></div>
  </dialog>

  <dialog v-if="authenticated" id="ospfWarningDialog" ref="ospfWarningDialog" class="editor-dialog ospf-warning-dialog" aria-labelledby="ospfWarningTitle" aria-describedby="ospfWarningDetail" @cancel.prevent="closeOspfWarning">
    <div class="dialog-head"><span class="dialog-icon warning">!</span><div><p class="eyebrow">OSPF MANAGEMENT</p><h2 id="ospfWarningTitle">应用 OSPF 配置前请确认</h2></div></div>
    <p id="ospfWarningDetail" class="ospf-warning-copy">保存并应用会对受管节点执行 BIRD 配置检查、部署和重载。建议先执行预检，并确认已有配置备份和可用的回滚条件。</p>
    <div class="dialog-actions"><button class="secondary-button" type="button" @click="closeOspfWarning">返回</button><button class="primary-button danger" type="button" @click="confirmOspfWarning">我已了解风险，继续</button></div>
  </dialog>

  <dialog v-if="authenticated" id="passwordDialog" ref="accountDialog" class="editor-dialog account-settings-dialog" aria-labelledby="passwordDialogTitle" @cancel.prevent="closeAccountSettings">
    <form id="passwordForm" ref="passwordForm" :aria-busy="passwordPending" @submit.prevent="changePassword">
      <div class="dialog-head"><span class="dialog-icon">A</span><div><p class="eyebrow">ADMIN</p><h2 id="passwordDialogTitle">账户设置</h2></div></div>
      <div id="accountSessionsApp"><AccountSessions /></div>
      <section class="password-settings-section" aria-labelledby="changePasswordTitle">
        <h3 id="changePasswordTitle">修改管理密码</h3>
        <div class="dialog-grid single-column-dialog account-password-fields">
          <div class="field full-width"><label for="currentPassword">当前密码</label><input id="currentPassword" v-model="currentPassword" type="password" maxlength="128" autocomplete="current-password" required></div>
          <div class="field full-width"><label for="newPassword">新密码</label><input id="newPassword" v-model="newPassword" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div>
          <div class="field full-width"><label for="newPasswordConfirmation">确认新密码</label><input id="newPasswordConfirmation" v-model="newPasswordConfirmation" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div>
          <p v-if="passwordError" id="passwordError" class="auth-error full-width" role="alert">{{ passwordError }}</p>
        </div>
      </section>
      <div class="dialog-actions"><button class="secondary-button" type="button" data-close="passwordDialog" :disabled="passwordPending" @click="closeAccountSettings">关闭</button><button id="savePasswordButton" class="primary-button" type="submit" :disabled="passwordPending">{{ passwordPending ? "正在更新密码" : "更新密码" }}</button></div>
    </form>
  </dialog>
</template>
