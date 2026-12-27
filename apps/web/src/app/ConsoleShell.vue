<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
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
import type { FollowReference } from "../resources/resource-inspection";
import type { Destination, Workspace } from "./navigation";
import { useSessionViewport } from "../sessions/use-session-viewport";
import { useConsoleLocation } from "./use-console-location";
import { useControllerStatus } from "./use-controller-status";
import { useMutations } from "./use-mutations";
import { loadAudit, loadBird, loadIbgp, loadOspf, loadResources } from "./workspace-loaders";

import DashboardOverview from "../dashboard/DashboardOverview.vue";
import HealthInspection from "../dashboard/HealthInspection.vue";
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
import type { BirdFocus, DashboardSelectionEventDetail, IbgpFocus, OspfFocus, ResourceSelection, ResourceWorkspaceTarget, ToastEventDetail } from "../shared/events";

defineProps<{ theme: "light" | "dark" }>();
const emit = defineEmits<{ toggleTheme: []; leave: [status?: AuthStatusResponse] }>();
const ibgp = ref<{ confirmLeave: (logout?: boolean) => boolean }>();
const healthTarget = shallowRef<{ nodeId: string; sessionId?: string }>();
const ibgpFocus = shallowRef<IbgpFocus>();
const ospfFocus = shallowRef<OspfFocus>();
const referenceReturn = shallowRef<FollowReference>();
const birdFocus = shallowRef<BirdFocus>();
const birdNode = ref<string>();
const bird = ref<{ confirmLogout: () => boolean }>();
const ospf = ref<{ confirmLogout: () => boolean }>();
const header = ref<InstanceType<typeof ConsoleHeader>>();
const sessionEditor = ref<InstanceType<typeof SessionEditor>>();
const overview = ref<InstanceType<typeof DashboardOverview>>();
const quickJump = ref<InstanceType<typeof QuickJump>>();
const account = ref<InstanceType<typeof AccountDialog>>();
const notices = ref<InstanceType<typeof ToastRegion>>();
const ospfWarning = ref<HTMLDialogElement>();
const active = ref<Workspace>("sessionWorkspace");
const opened = reactive(new Set<Workspace>());
const resourceSelection = shallowRef<ResourceSelection | null>(null);
const mutation = useMutations(reconcile);
// Keep the last caption while the wait dialog leaves, without delaying completion.
const waitCopy = computed<typeof mutation.value>(previous => mutation.value ?? previous ?? null);
useSessionViewport();
const failedRequest = ref("");
const { selectionLost, selectionLock } = useDashboardStore();
const { dirty: sessionDirty } = useSessionStore();
const { dashboard, health, loading, warning, refresh, retry, dashboardError, stale } =
  useControllerStatus(active, () => Boolean(mutation.value), status => emit("leave", status));
const { locate, clearLocation } = useConsoleLocation({
  active, dashboard, resource: showResource, session: selectDashboard, birdNode,
  open: id => activate(id, undefined, true),
});
const hasPeers = computed(() => dashboard.value?.peers.some(isEbgpDashboardPeer) ?? false);

async function reconcile(committed: boolean): Promise<void> {
  if (await refresh()) notices.value?.show(committed
    ? "配置已提交，已刷新库存。部署收尾仍在重试。"
    : "请求结果未知，已刷新库存和节点状态", "");
}

function confirmLogout(): boolean {
  if (referenceReturn.value && !window.confirm("退出将关闭引用清单并放弃其未保存草稿，确认退出？")) return false;
  return confirmLeaveSession() && ibgp.value?.confirmLeave(true) !== false && ospf.value?.confirmLogout() !== false
    && bird.value?.confirmLogout() !== false;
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

function activate(workspace: Workspace, target?: ResourceWorkspaceTarget, acknowledged = false, preserveSession = false): void {
  if (workspace === "ospfWorkspace" && !opened.has(workspace) && !acknowledged) {
    showDialog(ospfWarning.value);
    return;
  }
  if (workspace !== active.value) {
    if (active.value === "ibgpWorkspace" && ibgp.value?.confirmLeave() === false) return;
    const keepsDraft = (id: Workspace) => id === "sessionWorkspace" || id === "auditWorkspace" || id === "birdWorkspace";
    if (keepsDraft(active.value) && !preserveSession && !keepsDraft(workspace)) {
      if (!confirmLeaveSession()) return;
      useSessionStore().resetDraft();
    }
  }
  if (target) resourceSelection.value = { target };
  opened.add(workspace);
  active.value = workspace;
  if (workspace === "resourceWorkspace" && referenceReturn.value) {
    const action = referenceReturn.value;
    referenceReturn.value = undefined;
    ospfFocus.value = undefined;
    ibgpFocus.value = undefined;
    void nextTick(action.resume);
  }
  void nextTick(() => {
    if (active.value === workspace) window.scrollTo({ top: 0, behavior: "instant" });
  });
}

function closeWarning() {
  header.value?.restoreTabFocus();
  if (active.value === "resourceWorkspace" && referenceReturn.value) activate("resourceWorkspace");
}

async function followReference(action: FollowReference) {
  const { reference, location } = action;
  const inventory = dashboard.value?.inventory;
  referenceReturn.value = action;
  if (reference.kind === "ospf") {
    const nodeId = location?.nodeId ?? reference.nodeIds?.[0];
    if (nodeId && inventory?.ospfDomains.some(item => item.id === reference.id)) {
      ospfFocus.value = { nodeId, domainId: reference.id, location };
      activate("ospfWorkspace");
      return;
    }
  } else {
    const session = inventory?.sessions.find(item => item.id === reference.id);
    if (session?.managedBy?.kind === "ibgp-domain") {
      const { domainId, adjacencyId } = session.managedBy;
      locateIbgp({ domainId, adjacencyId, nodeId: session.nodeId, sessionId: session.id, location });
      return;
    }
    if (session && session.sessionType !== "ibgp") {
      await navigate({ kind: "session", nodeId: session.nodeId, peerId: session.peerId });
      if (referenceReturn.value !== action) return;
      if (dashboard.value?.selectedPeer?.session?.id === session.id) {
        await sessionEditor.value?.focusPolicy(location?.family, location?.direction);
        return;
      }
    }
  }
  activate("resourceWorkspace", undefined, false, true);
  notices.value?.show("未能切换到引用位置，已返回原清单。请核对当前草稿和库存版本。", "error");
}

function acceptOspf(): void {
  closeDialog(ospfWarning.value, () => {
    activate("ospfWorkspace", undefined, true);
    // Native dialogs restore focus to the tab that opened them.
    void nextTick(() => header.value?.focusSelectedTab());
  });
}

async function navigate(target: Destination): Promise<void> {
  if (target.kind === "workspace") return activate(target.id);
  if (target.kind === "route") {
    window.dispatchEvent(new CustomEvent("birdbox:route-path-open", { detail: { target: target.address } }));
    return;
  }
  if (target.kind === "resource") return showResource({ target: target.id, id: target.resourceId, keyword: target.keyword });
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
function resourceOpen(event: CustomEvent<ResourceSelection>): void {
  showResource(event.detail);
}
function showResource(selection: ResourceSelection) {
  activate("resourceWorkspace", undefined, false, true);
  if (active.value === "resourceWorkspace") resourceSelection.value = { ...selection };
}
function birdOpen(event: WindowEventMap["birdbox:workspace-bird-open"]): void {
  activate("birdWorkspace");
  if (active.value === "birdWorkspace") birdFocus.value = event.detail;
}
function sessionOpen(event: WindowEventMap["birdbox:workspace-session-open"]): void {
  void navigate({ kind: "session", ...event.detail });
}
function locateIbgp(target: IbgpFocus) {
  healthTarget.value = undefined;
  activate("ibgpWorkspace", undefined, false, true);
  if (active.value === "ibgpWorkspace") ibgpFocus.value = target;
}
function locateSession(nodeId: string, peerId: string) {
  healthTarget.value = undefined;
  void navigate({ kind: "session", nodeId, peerId });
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
  window.addEventListener("birdbox:workspace-session-open", sessionOpen);
  window.addEventListener("birdbox:workspace-bird-open", birdOpen);
  window.addEventListener("birdbox:dashboard-selection", select);
});
onBeforeUnmount(() => {
  window.removeEventListener("birdbox:toast", toast);
  window.removeEventListener("birdbox:operation-failed", recordFailure);
  window.removeEventListener("birdbox:workspace-resource-open", resourceOpen);
  window.removeEventListener("birdbox:workspace-session-open", sessionOpen);
  window.removeEventListener("birdbox:workspace-bird-open", birdOpen);
  window.removeEventListener("birdbox:dashboard-selection", select);
  clearLocation();
  clearDashboard();
  useSessionStore().resetDraft();
});
</script>

<template>
  <a href="#appMain" class="skip-to-main">跳到工作区</a>
  <ConsoleHeader ref="header" :theme="theme" :active="active" :health="health" :nodes="dashboard?.health.nodeStatuses" :warning="warning" :loading="loading"
    @toggle-theme="emit('toggleTheme')" @select="activate" @refresh="retry"
    @inspect="(nodeId, sessionId) => healthTarget = { nodeId, sessionId }"
    @jump="quickJump?.open()" @node="id => navigate({ kind: 'session', nodeId: id, peerId: null })" @settings="account?.open()" @logout="logout" />
  <QuickJump ref="quickJump" @navigate="navigate" />
  <HealthInspection v-if="healthTarget" v-bind="healthTarget" @close="healthTarget = undefined"
    @session="locateSession" @ibgp="locateIbgp" />

  <div class="console-main">
    <main id="appMain" tabindex="-1">
      <div v-if="referenceReturn && active !== 'resourceWorkspace'" class="dashboard-alert caution" role="status">
        <span>正在核对 {{ referenceReturn.reference.label }} · 已保留上游草稿</span>
        <button type="button" class="secondary-button" @click="activate('resourceWorkspace', undefined, false, true)">
          返回 {{ referenceReturn.origin }} 的引用
        </button>
      </div>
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
            <SessionEditor ref="sessionEditor" :active="active === 'sessionWorkspace'" :target-hidden="overview?.targetHidden"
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
          <component :is="view" ref="ibgp" :active="active === 'ibgpWorkspace'" :focus-target="ibgpFocus"
            @focused="ibgpFocus = undefined" />
        </DeferredView>
      </section>
      <section id="ospfWorkspace" class="workspace-panel ospf-workspace-panel" role="tabpanel"
        aria-labelledby="ospfWorkspaceTab" :hidden="active !== 'ospfWorkspace'">
        <DeferredView v-if="opened.has('ospfWorkspace')" v-slot="{ view }" label="OSPF 管理" :load="loadOspf">
          <component :is="view" ref="ospf" :active="active === 'ospfWorkspace'" :focus-target="ospfFocus" @focused="ospfFocus = undefined" />
        </DeferredView>
      </section>
      <section id="resourceWorkspace" class="workspace-panel resource-workspace" role="tabpanel"
        aria-labelledby="resourceWorkspaceTab" :hidden="active !== 'resourceWorkspace'">
        <div v-if="sessionDirty && active === 'resourceWorkspace'" class="dashboard-alert caution" role="status">
          <span>已保留 {{ dashboard?.selectedPeer?.name }} 的会话草稿。资源发生变化后需重新预检。</span>
          <button type="button" class="secondary-button" @click="activate('sessionWorkspace')">返回会话草稿</button>
        </div>
        <DeferredView v-if="opened.has('resourceWorkspace')" v-slot="{ view }" label="资源管理" :load="loadResources">
          <div id="resourceWorkspaceApp"><component :is="view" :selection="resourceSelection" :inline-policy="!!sessionEditor?.addingDefine" @location="locate" @follow="followReference" /></div>
        </DeferredView>
      </section>
      <section id="birdWorkspace" class="workspace-panel" role="tabpanel"
        aria-labelledby="birdWorkspaceTab" :hidden="active !== 'birdWorkspace'">
        <DeferredView v-if="opened.has('birdWorkspace')" v-slot="{ view }" label="BIRD 运维" :load="loadBird">
          <component :is="view" ref="bird" v-model:node-id="birdNode" :active="active === 'birdWorkspace'"
            :focus-target="birdFocus" :refresh-dashboard="refresh" @focused="birdFocus = undefined"
            @policies="showResource({ target: 'sourcePolicies' })"
            @nodes="id => showResource({ target: 'nodes', id })" @audit="activate('auditWorkspace')" />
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
        <strong id="mutationWaitTitle">{{ waitCopy?.title ?? "正在处理变更" }}</strong>
        <span id="mutationWaitDetail">{{ waitCopy?.detail ?? "正在变更，请等待节点返回结果" }}</span>
      </div>
    </div>
  </dialog>

  <dialog id="ospfWarningDialog" ref="ospfWarning" class="editor-dialog ospf-warning-dialog" @cancel.prevent="closeDialog(ospfWarning)" @close="closeWarning"
    aria-labelledby="ospfWarningTitle" aria-describedby="ospfWarningDetail">
    <div class="dialog-head">
      <span class="dialog-icon warning"><UiIcon name="warning" :size="22" /></span>
      <h2 id="ospfWarningTitle">应用 OSPF 配置前请确认</h2>
    </div>
    <p id="ospfWarningDetail" class="ospf-warning-copy">保存并应用会对受管节点执行 BIRD 配置检查、部署和重载。请先执行预检，确认已有配置备份和可用的回滚条件。</p>
    <div class="dialog-actions">
      <button class="secondary-button" type="button" @click="closeDialog(ospfWarning)">返回</button>
      <button class="primary-button danger" type="button" @click="acceptOspf">我已了解风险，继续</button>
    </div>
  </dialog>
</template>

<!-- Shared by the two topology editors. Load once so simultaneous first
     visits cannot race a pending or failed import of the shared sheet. -->
<style src="../topology/topology.css"></style>
<style src="../shared/forms.css"></style>
<style src="../sessions/forms.css"></style>
