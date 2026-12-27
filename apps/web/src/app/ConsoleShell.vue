<script setup lang="ts">
import "./workspace.css";
import "../sessions/editor.css";
import "../dashboard/runtime.css";
import "./dialogs.css";
import "../shared/protocols.css";
import "../topology/domain.css";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from "vue";
import type { AuthStatusResponse } from "@birdbox/contracts/auth";
import AccountDialog from "./AccountDialog.vue";
import ConsoleHeader from "./ConsoleHeader.vue";
import DeferredView from "./DeferredView.vue";
import QuickJump from "./QuickJump.vue";
import ToastRegion from "./ToastRegion.vue";
import type { Destination, Workspace } from "./navigation";
import { useControllerStatus } from "./use-controller-status";
import { useMutations } from "./use-mutations";
import { loadAudit, loadIbgp, loadOspf, loadResources } from "./workspace-loaders";

import DashboardOverview from "../dashboard/DashboardOverview.vue";
import DashboardRuntime from "../dashboard/DashboardRuntime.vue";
import ProtocolDetailsDialog from "../dashboard/ProtocolDetailsDialog.vue";
import RouteDetailsDialog from "../dashboard/RouteDetailsDialog.vue";
import RoutePathDialog from "../dashboard/RoutePathDialog.vue";
import { clearDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import { isEbgpDashboardPeer } from "../dashboard/peer-kind";
import SessionEditor from "../sessions/SessionEditor.vue";
import { confirmLeaveSession, useSessionStore } from "../sessions/session-store";
import UiIcon from "../shared/UiIcon.vue";
import { api } from "../shared/api-client";
import type { DashboardSelectionEventDetail, ResourceWorkspaceTarget, ToastEventDetail } from "../shared/events";

defineProps<{ theme: "light" | "dark" }>();
const emit = defineEmits<{ toggleTheme: []; leave: [status?: AuthStatusResponse] }>();
const ibgp = ref<{ confirmLeave: (logout?: boolean) => boolean }>();
const ospf = ref<{ confirmLogout: () => boolean }>();
const header = ref<InstanceType<typeof ConsoleHeader>>();
const overview = ref<InstanceType<typeof DashboardOverview>>();
const quickJump = ref<InstanceType<typeof QuickJump>>();
const account = ref<InstanceType<typeof AccountDialog>>();
const notices = ref<InstanceType<typeof ToastRegion>>();
const ospfWarning = ref<HTMLDialogElement>();
const active = ref<Workspace>("sessionWorkspace");
const opened = reactive(new Set<Workspace>());
const resourceSelection = shallowRef<{ target: ResourceWorkspaceTarget } | null>(null);
const mutation = useMutations(reconcile);
const failedRequest = ref("");
const { selectionLost, selectionLock } = useDashboardStore();
const { dashboard, health, loading, warning, refresh, retry, dashboardError, stale } =
  useControllerStatus(active, () => Boolean(mutation.value), status => emit("leave", status));
const hasPeers = computed(() => dashboard.value?.peers.some(isEbgpDashboardPeer) ?? false);

async function reconcile(committed: boolean): Promise<void> {
  if (await refresh()) notices.value?.show(committed
    ? "配置已提交，已刷新库存。部署收尾仍在重试。"
    : "请求结果未知，已刷新库存和节点状态", "");
}

function confirmLogout(): boolean {
  return confirmLeaveSession() && ibgp.value?.confirmLeave(true) !== false && ospf.value?.confirmLogout() !== false;
}

async function logout(): Promise<void> {
  if (!confirmLogout()) return;
  try {
    await api("/api/auth/logout", { method: "POST" });
    emit("leave");
  } catch (error) {
    notices.value?.show(error instanceof Error ? error.message : "退出失败，请重试", "error");
  }
}

function activate(workspace: Workspace, target?: ResourceWorkspaceTarget, acknowledged = false): void {
  if (workspace === "ospfWorkspace" && !opened.has(workspace) && !acknowledged) {
    if (!ospfWarning.value?.open) ospfWarning.value?.showModal();
    return;
  }
  if (workspace !== active.value) {
    if (active.value === "ibgpWorkspace" && ibgp.value?.confirmLeave() === false) return;
    const fromSession = active.value === "sessionWorkspace" || active.value === "auditWorkspace";
    if (fromSession && workspace !== "auditWorkspace" && workspace !== "sessionWorkspace") {
      if (!confirmLeaveSession()) return;
      useSessionStore().resetDraft();
    }
  }
  if (target) resourceSelection.value = { target };
  opened.add(workspace);
  active.value = workspace;
  void nextTick(() => {
    if (active.value === workspace) window.scrollTo({ top: 0, behavior: "instant" });
  });
}

function acceptOspf(): void {
  ospfWarning.value?.close();
  activate("ospfWorkspace", undefined, true);
  // Native dialogs restore focus to the tab that opened them.
  void nextTick(() => header.value?.focusSelectedTab());
}

async function navigate(target: Destination): Promise<void> {
  if (target.kind === "workspace") return activate(target.id);
  if (target.kind === "resource") return activate("resourceWorkspace", target.id);
  activate("sessionWorkspace");
  if (active.value === "sessionWorkspace") await overview.value?.jumpTo(target.nodeId, target.peerId);
}

async function selectDashboard(nodeId: string | null, peerId: string | null): Promise<boolean> {
  const current = dashboard.value?.selection;
  const changing = nodeId !== current?.nodeId || peerId !== current?.peerId;
  if (changing && !confirmLeaveSession()) return false;
  return refresh(nodeId, peerId, changing ? selectionLock.value : null);
}

function discardMissingPeer(): void {
  if (!selectionLost.value || !confirmLeaveSession()) return;
  void refresh(undefined, undefined, selectionLock.value);
}

function recordFailure(event: CustomEvent<{ id: string }>): void {
  failedRequest.value = event.detail.id;
}
function resourceOpen(event: CustomEvent<{ target: ResourceWorkspaceTarget }>): void {
  activate("resourceWorkspace", event.detail.target);
}
function select(event: CustomEvent<DashboardSelectionEventDetail>): void {
  void selectDashboard(event.detail.nodeId, event.detail.peerId);
}
function toast(event: CustomEvent<ToastEventDetail>): void {
  if (typeof event.detail?.message === "string") notices.value?.show(event.detail.message, event.detail.type ?? "");
}

onMounted(() => {
  window.addEventListener("birdbox:toast", toast);
  window.addEventListener("birdbox:operation-failed", recordFailure);
  window.addEventListener("birdbox:workspace-resource-open", resourceOpen);
  window.addEventListener("birdbox:dashboard-selection", select);
});
onBeforeUnmount(() => {
  window.removeEventListener("birdbox:toast", toast);
  window.removeEventListener("birdbox:operation-failed", recordFailure);
  window.removeEventListener("birdbox:workspace-resource-open", resourceOpen);
  window.removeEventListener("birdbox:dashboard-selection", select);
  clearDashboard();
  useSessionStore().resetDraft();
});
</script>

<template>
  <a href="#appMain" class="skip-to-main">跳到工作区</a>
  <ConsoleHeader ref="header" :theme="theme" :active="active" :health="health" :nodes="dashboard?.health.nodeStatuses" :warning="warning" :loading="loading"
    @toggle-theme="emit('toggleTheme')" @select="activate" @refresh="retry"
    @jump="quickJump?.open()" @node="id => navigate({ kind: 'session', nodeId: id, peerId: null })" @settings="account?.open()" @logout="logout" />
  <QuickJump ref="quickJump" @navigate="navigate" />

  <div class="console-main">
    <main id="appMain" tabindex="-1">
      <div v-if="warning" role="alert" class="dashboard-alert" :class="{ caution: !dashboardError }">
        <UiIcon name="warning" /><span>{{ warning }}</span>
        <button v-if="selectionLost" class="secondary-button" type="button" :disabled="loading" @click="discardMissingPeer">
          {{ selectionLock ? "放弃草稿并刷新" : "刷新" }}
        </button>
        <button v-else class="secondary-button" type="button" :disabled="loading" @click="retry">{{ dashboardError ? '重试' : '刷新' }}</button>
      </div>
      <section id="sessionWorkspace" class="workspace-panel" role="tabpanel"
        aria-labelledby="sessionWorkspaceTab" :hidden="active !== 'sessionWorkspace'">
        <div v-if="dashboard || !dashboardError" id="dashboardOverviewApp" class="dashboard-overview-host">
          <DashboardOverview ref="overview" :select="selectDashboard" :stale="stale" :error="dashboardError" />
        </div>
        <div v-show="dashboard?.node" class="session-workspace-grid" :class="{ 'single-column': !hasPeers }">
          <div v-show="hasPeers" id="sessionEditorApp">
            <SessionEditor :active="active === 'sessionWorkspace'" :target-hidden="overview?.targetHidden"
              @locate="overview?.locatePeer()" />
          </div>
          <section v-if="dashboard?.node" class="inspect-section" aria-labelledby="inspectTitle">
            <div id="dashboardRuntimeApp"><DashboardRuntime /></div>
          </section>
        </div>
      </section>

      <section id="ibgpWorkspace" class="workspace-panel ibgp-workspace-panel" role="tabpanel"
        aria-labelledby="ibgpWorkspaceTab" :hidden="active !== 'ibgpWorkspace'">
        <DeferredView v-if="opened.has('ibgpWorkspace')" v-slot="{ view }" label="iBGP 管理" :load="loadIbgp">
          <component :is="view" ref="ibgp" :active="active === 'ibgpWorkspace'" />
        </DeferredView>
      </section>
      <section id="ospfWorkspace" class="workspace-panel ospf-workspace-panel" role="tabpanel"
        aria-labelledby="ospfWorkspaceTab" :hidden="active !== 'ospfWorkspace'">
        <DeferredView v-if="opened.has('ospfWorkspace')" v-slot="{ view }" label="OSPF 管理" :load="loadOspf">
          <component :is="view" ref="ospf" :active="active === 'ospfWorkspace'" />
        </DeferredView>
      </section>
      <section id="resourceWorkspace" class="workspace-panel resource-workspace" role="tabpanel"
        aria-labelledby="resourceWorkspaceTab" :hidden="active !== 'resourceWorkspace'">
        <DeferredView v-if="opened.has('resourceWorkspace')" v-slot="{ view }" label="资源管理" :load="loadResources">
          <div id="resourceWorkspaceApp"><component :is="view" :selection="resourceSelection" /></div>
        </DeferredView>
      </section>
      <section id="auditWorkspace" class="workspace-panel" role="tabpanel"
        aria-labelledby="auditWorkspaceTab" :hidden="active !== 'auditWorkspace'">
        <DeferredView v-if="opened.has('auditWorkspace')" v-slot="{ view }" label="操作审计" :load="loadAudit">
          <component :is="view" :active="active === 'auditWorkspace'" :failed-request="failedRequest" />
        </DeferredView>
      </section>
    </main>
  </div>

  <div id="operationStatus" class="visually-hidden" role="status" aria-live="polite">{{ mutation?.title ?? "" }}</div>
  <ToastRegion ref="notices" />
  <div id="routeDetailsApp"><RouteDetailsDialog /></div>
  <div id="protocolDetailsApp"><ProtocolDetailsDialog /></div>
  <div id="routePathApp"><RoutePathDialog /></div>
  <AccountDialog ref="account" :confirm-logout="confirmLogout" />

  <dialog id="mutationWaitDialog" ref="mutationDialog" class="mutation-wait-dialog"
    aria-labelledby="mutationWaitTitle" aria-describedby="mutationWaitDetail" @cancel.prevent>
    <div class="mutation-wait-content" role="status" aria-live="polite" aria-atomic="true">
      <span class="mutation-wait-spinner" aria-hidden="true"></span>
      <div class="mutation-wait-copy">
        <strong id="mutationWaitTitle">{{ mutation?.title ?? "正在处理变更" }}</strong>
        <span id="mutationWaitDetail">{{ mutation?.detail ?? "正在变更，请等待节点返回结果" }}</span>
      </div>
    </div>
  </dialog>

  <dialog id="ospfWarningDialog" ref="ospfWarning" class="editor-dialog ospf-warning-dialog" @close="header?.restoreTabFocus()"
    aria-labelledby="ospfWarningTitle" aria-describedby="ospfWarningDetail">
    <div class="dialog-head">
      <span class="dialog-icon warning"><UiIcon name="warning" :size="22" /></span>
      <h2 id="ospfWarningTitle">应用 OSPF 配置前请确认</h2>
    </div>
    <p id="ospfWarningDetail" class="ospf-warning-copy">保存并应用会对受管节点执行 BIRD 配置检查、部署和重载。请先执行预检，确认已有配置备份和可用的回滚条件。</p>
    <div class="dialog-actions">
      <button class="secondary-button" type="button" @click="ospfWarning?.close()">返回</button>
      <button class="primary-button danger" type="button" @click="acceptOspf">我已了解风险，继续</button>
    </div>
  </dialog>
</template>

<!-- Shared by the two topology editors. Load once so simultaneous first
     visits cannot race a pending or failed import of the shared sheet. -->
<style src="../topology/topology.css"></style>
<style src="../shared/forms.css"></style>
<style src="../sessions/forms.css"></style>
