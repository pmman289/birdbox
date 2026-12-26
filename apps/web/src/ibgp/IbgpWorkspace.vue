<script setup lang="ts">
import FormHeader from "../shared/FormHeader.vue";
import { scrollBehavior } from "../shared/motion";
import UiIcon from "../shared/UiIcon.vue";
import { useConnectionSelection } from "../topology/use-connection-selection";
import ConnectionBar from "../topology/ConnectionBar.vue";
import TopologyConnector from "../topology/TopologyConnector.vue";
import TopologyControls from "../topology/TopologyControls.vue";
import { SECRET_PLACEHOLDER } from "@birdbox/contracts/credential-fields";
import { useIbgpRuntime } from "./use-ibgp-runtime";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";

import type {
  DeploymentReport,
  IbgpDomainListResponse,
  IbgpDomainMutationResponse,
  IbgpDomainPreviewResponse,
  IbgpPreviewSide,
} from "@birdbox/contracts/api";
import type {
  AddressFamily,
  BgpSession,
  IbgpAdjacency,
  IbgpDomain,
  Inventory,
  ManagedNode,
  Peer,
  PolicyFunction,
} from "@birdbox/contracts/inventory";

import { useDashboardStore } from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";
import { needsReconciliation, reconcileDomain } from "../shared/reconcile-write";
import { cloneReactive } from "../shared/clone-reactive";
import { uniqueBirdName } from "../shared/resource-names";
import { canvasMembers, configuredDomain, memberLayout, setMemberAddress } from "./domain-draft";
import { useIbgpCanvas } from "./use-ibgp-canvas";
import IbgpCandidatePreview from "./IbgpCandidatePreview.vue";
import ProtocolWorkflow from "../shared/ProtocolWorkflow.vue";
import { insertFunction } from "../sessions/channel-policy";
import PolicyActionDialog from "../sessions/PolicyActionDialog.vue";
import { defaultBgpOptions, defaultChannel } from "../sessions/session-draft";
import IbgpSessionSideEditor from "./IbgpSessionSideEditor.vue";

const { dashboard } = useDashboardStore();
const domains = ref<IbgpDomain[]>([]);
const selectedDomainId = ref<string | null>(null);
const selectedNodeId = ref<string | null>(null);
const selectedAdjacencyId = ref<string | null>(null);
const leftEditor = useTemplateRef<InstanceType<typeof IbgpSessionSideEditor>>("leftEditor");
const rightEditor = useTemplateRef<InstanceType<typeof IbgpSessionSideEditor>>("rightEditor");
const endpointView = ref<"left" | "right" | "both">("left");
const workspace = ref<HTMLElement | null>(null);
const reviewDialog = ref<HTMLDialogElement | null>(null);
const draft = ref<IbgpDomain | null>(null);
const sessionDrafts = ref<Record<string, BgpSession>>({});
const loading = ref(false);
const saving = ref(false);
const layoutSaving = ref(false);
const error = ref("");
const previewPending = ref(false);
const previewValid = ref<boolean | null>(null);
const previewError = ref("");
const previewSides = ref<IbgpPreviewSide[]>([]);
const inventoryRevision = ref<number | null | undefined>(undefined);
const reviewed = ref<{ signature: string; response: IbgpDomainPreviewResponse } | null>(null);
const conflict = ref(false);
const latestContext = ref<IbgpDomainListResponse | null>(null);
const comparedDomain = computed(() => latestContext.value?.domains.find(item => item.id === (selectedDomainId.value || draft.value?.id)));
const lifetime = new AbortController();
let comparisonController: AbortController | null = null;
const deploymentResult = ref<DeploymentReport | null>(null);
const reviewOpen = ref(false);
const inventorySnapshot = ref<Inventory | null>(null);
const draftDirty = ref(false);
const leftSideColumn = ref<HTMLElement | null>(null);
const rightSideColumn = ref<HTMLElement | null>(null);
const props = defineProps<{ active: boolean }>();
const policyActionDialog = ref<InstanceType<typeof PolicyActionDialog> | null>(
  null,
);
const policyActionContext = ref<{
  sessionId: string;
  family: AddressFamily;
  direction: "import" | "export";
} | null>(null);
let previewAbort: AbortController | null = null;
let adjacencySequence = 0;
let mounted = false;
let suppressDraftDirty = false;

const currentInventory = computed<Inventory | null>(
  // The domain endpoint returns the inventory used for its preview. Prefer it
  // over a possibly stale dashboard selection after a workspace refresh.
  () => inventorySnapshot.value ?? dashboard.value?.inventory ?? null,
);
const nodes = computed<ManagedNode[]>(
  () => currentInventory.value?.nodes ?? [],
);
const connection = useConnectionSelection(() => nodes.value, connectPair);
const { step: connectionStep, first: firstNode, second: secondNode, choosing, from, to } = connection;
const selectedAdjacency = computed(() => choosing.value ? null :
  draft.value?.adjacencies.find(item => item.id === selectedAdjacencyId.value) ?? null);
const linkChoices = computed(() => {
  const names = new Map(nodes.value.map(node => [node.id, node.name]));
  return (draft.value?.adjacencies ?? []).map(edge => ({
    id: edge.id,
    label: `${names.get(edge.leftNodeId)} ↔ ${names.get(edge.rightNodeId)}`,
  }));
});
// The workspace stays mounted between tabs. Only a clean draft may take a
// fresh snapshot automatically. Dirty editors retain the revision they read.
const reloadKey = ref(0);
watch([() => props.active, reloadKey], ([active], _, onCleanup) => {
  if (!active) connection.clear();
  if (!active || draftDirty.value || saving.value || layoutSaving.value) return;
  const controller = new AbortController();
  onCleanup(() => {
    controller.abort();
    loading.value = false;
  });
  void loadDomains(controller.signal);
}, { immediate: true });

const { refresh: refreshEndpoints, status: endpointStatus, pending: endpointsPending, failures: endpointFailures } =
  useIbgpRuntime(() => props.active && !loading.value, selectedAdjacency);

const selectedPairSessions = computed(() => {
  const adjacency = selectedAdjacency.value;
  if (!adjacency) return { left: null, right: null };
  return {
    left: sessionDrafts.value[adjacency.leftSessionId] ?? null,
    right: sessionDrafts.value[adjacency.rightSessionId] ?? null,
  };
});
const leftSession = computed(() => selectedPairSessions.value.left);
const rightSession = computed(() => selectedPairSessions.value.right);
const policySession = computed(() => {
  const sessionId = policyActionContext.value?.sessionId;
  return sessionId ? sessionDrafts.value[sessionId] ?? null : null;
});
const inventoryDefines = computed(() => currentInventory.value?.defines ?? []);
const inventoryFunctions = computed(() => currentInventory.value?.functions ?? []);
const inventoryFilters = computed(() => currentInventory.value?.filters ?? []);
function peerForSide(side: "left" | "right"): Peer | null {
  const domain = draft.value;
  const adjacency = selectedAdjacency.value;
  const session = selectedPairSessions.value[side];
  if (!domain || !adjacency || !session) return null;
  const remoteNodeId =
    side === "left" ? adjacency.rightNodeId : adjacency.leftNodeId;
  const remoteSessionId =
    side === "left" ? adjacency.rightSessionId : adjacency.leftSessionId;
  const remote = domain.members.find(
    (member) => member.nodeId === remoteNodeId,
  );
  const remoteNode = nodes.value.find((node) => node.id === remoteNodeId);
  if (!remote) return null;
  return {
    id: session.peerId,
    nodeId: session.nodeId,
    name: remoteNode?.name ?? remoteNodeId,
    address: remote.address,
    asn: domain.asn,
    port: sessionDrafts.value[remoteSessionId]?.localPort ?? remoteNode?.listenPort ?? 179,
    managedBy: session.managedBy,
  };
}

const leftPeer = computed(() => peerForSide("left"));
const rightPeer = computed(() => peerForSide("right"));
const leftNode = computed(() =>
  nodes.value.find((node) => node.id === selectedAdjacency.value?.leftNodeId) ?? null,
);
const rightNode = computed(() =>
  nodes.value.find((node) => node.id === selectedAdjacency.value?.rightNodeId) ?? null,
);
const selectedPreviewSides = computed(() =>
  previewSides.value.filter(
    (item) => item.session.managedBy?.adjacencyId === selectedAdjacencyId.value,
  ),
);

function previewForSession(sessionId: string): IbgpPreviewSide | null {
  return selectedPreviewSides.value.find((item) => item.session.id === sessionId) ?? null;
}

const leftPreview = computed(() =>
  leftSession.value ? previewForSession(leftSession.value.id) : null,
);
const rightPreview = computed(() =>
  rightSession.value ? previewForSession(rightSession.value.id) : null,
);

function markDraftDirty(): void {
  draftDirty.value = true;
}

function confirmDiscardDraft(): boolean {
  if (saving.value) return false;
  if (!draftDirty.value) return true;
  return window.confirm("当前 iBGP 域有未保存的双端配置，切换后将丢失这些修改。是否继续？");
}

function handleDomainSelect(event: Event): void {
  const next = (event.target as HTMLSelectElement).value || null;
  if (next) selectDomain(next);
  (event.target as HTMLSelectElement).value = selectedDomainId.value ?? "";
}

async function focusPairSide(side: "left" | "right"): Promise<void> {
  endpointView.value = side;
  await nextTick();
  const target = side === "left" ? leftSideColumn.value : rightSideColumn.value;
  target?.scrollTo({ top: 0 });
  const panel = target?.closest<HTMLElement>(".ibgp-pair-workspace");
  panel?.scrollTo({ top: 0 });
  if ((workspace.value?.clientWidth ?? 0) < 1100) panel?.scrollIntoView({ block: "start" });
}

const configuredMemberCount = computed(() => {
  const domain = draft.value;
  return domain ? configuredDomain(domain, storedDomain(domain.id)).members.length : 0;
});
const workflowSteps = computed(() => [
  { id: "domain", title: "域与节点", detail: `${configuredMemberCount.value} 个成员 · AS${draft.value?.asn ?? '未设置'}` },
  { id: "connections", title: "连接与双端", detail: draft.value?.adjacencies.length ? `${draft.value.adjacencies.length} 条连接 · 分端编辑` : "在拓扑中选择端点 A 和端点 B" },
  { id: "review", title: "预检与应用", detail: previewValid.value ? "当前草稿已通过预检" : "保存时检查实际变更节点", disabled: previewPending.value },
]);
async function focusWorkflowStep(id: string): Promise<void> {
  if (id === "review") {
    await openReview();
    return;
  }
  const selector = id === "domain" ? ".ibgp-domain-strip" : ".ibgp-connection-panel";
  const target = workspace.value?.querySelector<HTMLElement>(selector);
  target?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  target?.focus({ preventScroll: true });
}

function clone<T>(value: T): T {
  return cloneReactive(value);
}

const canvas = useTemplateRef<HTMLElement>("canvas");
const {
  canvasNodes, layoutForId, startDrag, dragNode, stopDrag, shouldSelect, dragging,
  position, center, zoom, scale, viewportEvents, minimum: minimumScale, worldStyle, focusPoint,
} = useIbgpCanvas(canvas, draft, nodes,
  () => !props.active || saving.value || layoutSaving.value || choosing.value,
  nodeId => void saveLayout(nodeId),
);

function locateNode(id: string): void {
  if (choosing.value) connection.choose(id);
  else focusPoint(position(id));
}

function edgeCoordinates(item: IbgpAdjacency) {
  const a = position(item.leftNodeId);
  const b = position(item.rightNodeId);
  return { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
}

function makeDraft(): IbgpDomain {
  const members = canvasMembers(nodes.value);
  return {
    id: "",
    name: "新 iBGP 域",
    asn: members.length
      ? (currentInventory.value?.sessions.find(
          (session) => session.nodeId === members[0]?.nodeId,
        )?.localAsn ?? 65000)
      : 65000,
    members,
    adjacencies: [],
    layout: {},
  };
}

function makeSession(
  adjacency: IbgpAdjacency,
  side: "left" | "right",
): BgpSession {
  const domain = draft.value!;
  const nodeId = side === "left" ? adjacency.leftNodeId : adjacency.rightNodeId;
  const localNode = nodes.value.find((node) => node.id === nodeId);
  const localMember = domain.members.find(
    (member) => member.nodeId === nodeId,
  )!;
  const remoteNodeId =
    side === "left" ? adjacency.rightNodeId : adjacency.leftNodeId;
  const remoteNode = nodes.value.find((node) => node.id === remoteNodeId);
  const sessionId =
    side === "left" ? adjacency.leftSessionId : adjacency.rightSessionId;
  const peerId = `${adjacency.id}_peer_${side}`;
  return {
    id: sessionId,
    nodeId,
    peerId,
    protocolName: uniqueBirdName(
      currentInventory.value ?? {
        version: 31,
        nodes: [],
        peers: [],
        defines: [],
        functions: [],
        filters: [],
        rpki: [],
        staticProtocols: [],
        directProtocols: [],
        kernelProtocols: [],
        pipeProtocols: [],
        sourcePolicies: [],
        sessions: [],
        ibgpDomains: [],
        ospfDomains: [],
        ospfLayout: {},
      },
      "ibgp",
      `${domain.name} ${remoteNode?.name ?? remoteNodeId}`,
      [],
      48,
    ),
    localAddress: localMember.address,
    localAsn: domain.asn,
    localPort: localNode?.listenPort ?? 179,
    bgp: { ...defaultBgpOptions(), connectionMode: "multihop" },
    channels: {
      ipv4: defaultChannel(),
      ipv6: defaultChannel(),
    },
    enabled: adjacency.enabled,
    sessionType: "ibgp",
    managedBy: {
      kind: "ibgp-domain",
      domainId: domain.id || "ibgp_preview",
      adjacencyId: adjacency.id,
    },
  };
}

function ensureAdjacencySessions(adjacency: IbgpAdjacency): void {
  for (const side of ["left", "right"] as const) {
    const id =
      side === "left" ? adjacency.leftSessionId : adjacency.rightSessionId;
    sessionDrafts.value[id] ??= makeSession(adjacency, side);
  }
}

function storedDomain(id: string) {
  return currentInventory.value?.ibgpDomains.find(domain => domain.id === id);
}

function domainPayload(value: IbgpDomain): Record<string, unknown> {
  return {
    ...clone(configuredDomain(value, storedDomain(value.id))),
    sessionUpdates: Object.values(sessionDrafts.value).map(clone),
  };
}

async function loadDomains(signal: AbortSignal): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    const response = await api<IbgpDomainListResponse>("/api/ibgp-domains", { signal });
    if (signal.aborted) return;
    if (draftDirty.value || saving.value) return;
    inventoryRevision.value = response.inventoryRevision;
    inventorySnapshot.value = response.inventory;
    domains.value = response.domains;
    const existing = response.domains.find(domain => domain.id === selectedDomainId.value);
    if (existing) selectDomain(existing.id, true);
    else if (draft.value && !selectedDomainId.value) newDomain();
    else if (response.domains[0]) selectDomain(response.domains[0].id, true);
    else if (draft.value) newDomain();
  } catch (cause) {
    if (signal.aborted) return;
    error.value = cause instanceof Error ? cause.message : "无法加载 iBGP 域";
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}

function selectDomain(domainId: string, reload = false): void {
  const domain = domains.value.find((item) => item.id === domainId);
  if (!domain) return;
  if (domain.id === selectedDomainId.value && !reload) return;
  if (!confirmDiscardDraft()) return;
  resetReview();
  selectedDomainId.value = domainId;
  draft.value = clone(domain);
  draft.value.members = canvasMembers(nodes.value, storedDomain(domain.id)?.members ?? domain.members);
  const initial = domain.adjacencies[0];
  selectedNodeId.value = initial?.leftNodeId ?? draft.value.members[0]?.nodeId ?? null;
  selectedAdjacencyId.value = initial?.id ?? null;
  const authoritativeSessions = inventorySnapshot.value?.sessions
    ?? dashboard.value?.inventory.sessions
    ?? [];
  suppressDraftDirty = true;
  try {
    sessionDrafts.value = Object.fromEntries(
      authoritativeSessions
        .filter((session) => session.managedBy?.domainId === domainId)
        .map((session) => [session.id, clone(session)]),
    );
    for (const adjacency of draft.value.adjacencies)
      ensureAdjacencySessions(adjacency);
  } finally {
    suppressDraftDirty = false;
  }
  draftDirty.value = false;
  connection.clear();
}

function newDomain(): void {
  if (!confirmDiscardDraft()) return;
  resetReview();
  selectedDomainId.value = null;
  draft.value = makeDraft();
  selectedNodeId.value = draft.value.members[0]?.nodeId ?? null;
  selectedAdjacencyId.value = null;
  suppressDraftDirty = true;
  sessionDrafts.value = {};
  suppressDraftDirty = false;
  connection.clear();
  previewSides.value = [];
  previewValid.value = null;
  draftDirty.value = false;
}

function resetReview(): void {
  comparisonController?.abort();
  comparisonController = null;
  previewAbort?.abort();
  previewAbort = null;
  previewPending.value = false;
  reviewed.value = null;
  previewValid.value = null;
  previewSides.value = [];
  previewError.value = "";
  conflict.value = false;
  error.value = "";
  latestContext.value = null;
  reviewOpen.value = false;
  deploymentResult.value = null;
  if (reviewDialog.value?.open) reviewDialog.value.close();
}

async function compareLatest(): Promise<void> {
  comparisonController?.abort();
  const controller = new AbortController();
  comparisonController = controller;
  latestContext.value = null;
  try {
    const context = await api<IbgpDomainListResponse>("/api/ibgp-domains", { signal: controller.signal });
    if (!controller.signal.aborted && conflict.value) latestContext.value = context;
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : "读取最新版本失败";
  } finally {
    if (comparisonController === controller) comparisonController = null;
  }
}
function rebaseDraft(useLatest: boolean): void {
  const context = latestContext.value;
  if (!context || !draft.value) return;
  const latest = comparedDomain.value;
  domains.value = context.domains;
  inventorySnapshot.value = context.inventory;
  inventoryRevision.value = context.inventoryRevision;
  conflict.value = false;
  error.value = "";
  latestContext.value = null;
  reviewed.value = null;
  if (useLatest) {
    draftDirty.value = false;
    if (latest) selectDomain(latest.id, true);
    else newDomain();
  } else if (latest) {
    selectedDomainId.value = latest.id;
    // Keep edited endpoints while making newly managed nodes selectable.
    const known = new Set(draft.value.members.map(member => member.nodeId));
    for (const member of canvasMembers(nodes.value, storedDomain(latest.id)?.members ?? latest.members)) {
      if (known.has(member.nodeId)) continue;
      draft.value.members.push(clone(member));
      const position = latest.layout[member.nodeId];
      if (position) draft.value.layout[member.nodeId] = clone(position);
    }
  } else if (selectedDomainId.value || draft.value.id) {
    selectedDomainId.value = null;
    draft.value.id = "";
    // A deleted session cannot restore masked credentials from the server.
    for (const session of Object.values(sessionDrafts.value)) {
      if (session.bgp.password === SECRET_PLACEHOLDER) session.bgp.password = "";
      if (session.bgp.aoKeys === SECRET_PLACEHOLDER) session.bgp.aoKeys = "";
    }
  }
  if (!useLatest && !conflict.value) void openReview();
}

async function openReview(): Promise<void> {
  if (!draft.value || saving.value || conflict.value || layoutSaving.value) return;
  for (const [side, editor] of [["left", leftEditor.value], ["right", rightEditor.value]] as const) {
    const problem = editor?.firstProblem();
    if (!problem) continue;
    invalidateReview();
    error.value = problem.message;
    dispatchToast(problem.message, "error");
    if (endpointView.value !== "both") await focusPairSide(side);
    await problem.reveal();
    return;
  }
  error.value = "";
  reviewOpen.value = true;
  await nextTick();
  if (!reviewDialog.value?.open) reviewDialog.value?.showModal();
  await runPreview();
}

function closeReview(): void {
  previewAbort?.abort();
  reviewOpen.value = false;
  if (reviewDialog.value?.open) reviewDialog.value.close();
}

async function applyReviewedDomain(): Promise<void> {
  if (!draft.value || saving.value || conflict.value || layoutSaving.value) return;
  const accepted = reviewed.value;
  if (!accepted || !accepted.response.valid || accepted.signature !== previewSignature.value || conflict.value) return;
  saving.value = true;
  error.value = "";
  const positions = draft.value.layout;
  const layout = memberLayout(positions, accepted.response.domain.members);
  const newPositions = !selectedDomainId.value && Object.keys(positions).length > Object.keys(layout).length;
  const restorePositions = () => {
    if (!draft.value) return;
    draft.value.layout = { ...positions, ...draft.value.layout };
    if (newPositions) void saveLayout();
  };
  try {
    const path = selectedDomainId.value ? `/api/ibgp-domains/${selectedDomainId.value}` : "/api/ibgp-domains";
    const response = await api<IbgpDomainMutationResponse & { domain: IbgpDomain }>(path, {
      method: selectedDomainId.value ? "PUT" : "POST",
      body: JSON.stringify({ ...accepted.response.domain, layout, sessionUpdates: accepted.response.sessions,
        inventoryRevision: accepted.response.inventoryRevision, mode: "apply", previewId: accepted.response.previewId, candidateHash: accepted.response.candidateHash }),
    });
    const domainsById = new Map(domains.value.map(item => [item.id, item]));
    domainsById.set(response.domain.id, response.domain);
    acceptSavedDomains({ ...response, domains: [...domainsById.values()] }, response.domain.id);
    restorePositions();
    deploymentResult.value = response.deployment ?? null;
    window.dispatchEvent(new CustomEvent("birdbox:dashboard-selection", { detail: { nodeId: selectedNodeId.value, peerId: null } }));
  } catch (cause) {
    if (needsReconciliation(cause)) {
      const { domain, previewId, inventoryRevision: revision } = accepted.response;
      const saved = await reconcileDomain<IbgpDomainListResponse>(
        "/api/ibgp-domains", domain.id, revision, { kind: "apply", previewId }, lifetime.signal,
      );
      if (!mounted) return;
      if (saved) {
        acceptSavedDomains(saved, domain.id);
        restorePositions();
        dispatchToast(cause.committed ? cause.message : "已确认服务端 iBGP 配置与预检一致，请查看节点运行态");
        return;
      }
      // A create request gets its stable ID from the reviewed candidate.
      // Keep it for comparison even if the controller lost its ticket cache.
      if (!selectedDomainId.value && draft.value) draft.value.id = domain.id;
      conflict.value = true;
    }
    error.value = cause instanceof Error ? cause.message : "保存 iBGP 域失败";
    if (cause instanceof ApiError && cause.data && typeof cause.data === "object" && "deployment" in cause.data) {
      deploymentResult.value = (cause.data as { deployment?: DeploymentReport }).deployment ?? null;
    }
    if (cause instanceof ApiError && cause.code === "STATE_CONFLICT") conflict.value = true;
    if (cause instanceof ApiError && cause.code === "IBGP_PREVIEW_STALE") reviewed.value = null;
    closeReview();
  } finally {
    saving.value = false;
    if (accepted !== reviewed.value || conflict.value) closeReview();
  }
}

function acceptSavedDomains(response: IbgpDomainListResponse, selectedId?: string): void {
  inventorySnapshot.value = response.inventory;
  inventoryRevision.value = response.inventoryRevision;
  domains.value = response.domains;
  draftDirty.value = false;
  saving.value = false;
  const target = selectedId ?? response.domains[0]?.id;
  if (target) selectDomain(target, true);
  else newDomain();
}

async function removeDomain(): Promise<void> {
  if (
    saving.value ||
    !selectedDomainId.value ||
    !window.confirm("删除该 iBGP 域及其全部双向会话？")
  )
    return;
  const removedId = selectedDomainId.value;
  saving.value = true;
  try {
    const response = await api<{ inventory: Inventory; inventoryRevision?: number | null }>(`/api/ibgp-domains/${selectedDomainId.value}`, {
      method: "DELETE", body: JSON.stringify({ inventoryRevision: inventoryRevision.value }),
    });
    acceptSavedDomains({ ...response, domains: domains.value.filter(domain => domain.id !== removedId) });
  } catch (cause) {
    if (needsReconciliation(cause)) {
      const saved = await reconcileDomain<IbgpDomainListResponse>(
        "/api/ibgp-domains", removedId, inventoryRevision.value, { kind: "delete" }, lifetime.signal,
      );
      if (!mounted) return;
      if (saved) {
        acceptSavedDomains(saved);
        dispatchToast(cause.committed ? cause.message : "已确认服务端不再包含该 iBGP 域");
        return;
      }
      conflict.value = true;
    }
    error.value = cause instanceof Error ? cause.message : "删除 iBGP 域失败";
    if (cause instanceof ApiError && cause.code === "STATE_CONFLICT") conflict.value = true;
  } finally {
    saving.value = false;
  }
}

async function saveLayout(nodeId?: string): Promise<void> {
  if (!selectedDomainId.value || !draft.value || saving.value || layoutSaving.value) return;
  const domainId = selectedDomainId.value;
  const layout = nodeId ? { [nodeId]: draft.value.layout[nodeId]! } : draft.value.layout;
  layoutSaving.value = true;
  try {
    const response = await api<{ domain?: IbgpDomain }>(`/api/ibgp-domains/${domainId}/layout`, {
      method: "PATCH",
      body: JSON.stringify({ layout }),
      mutationWait: false,
    });
    const target = domains.value.find(domain => domain.id === domainId);
    if (target) target.layout = response.domain?.layout ?? { ...target.layout, ...layout };
    // A coordinate patch cannot change the routing revision or invalidate a preview.
    if (selectedDomainId.value === domainId && draft.value && response.domain) {
      draft.value.layout = { ...draft.value.layout, ...response.domain.layout };
    }
  } catch (cause) {
    if (selectedDomainId.value === domainId) error.value = cause instanceof Error ? cause.message : "保存拓扑位置失败";
  } finally {
    layoutSaving.value = false;
  }
}

function revealPair(): void {
  void nextTick(() => {
    const panel = workspace.value?.querySelector<HTMLElement>(".ibgp-pair-workspace");
    if (!panel) return;
    panel.scrollTop = 0;
    if (endpointView.value === "both" || (workspace.value?.clientWidth ?? 0) < 1100) {
      panel.scrollIntoView({ block: "start", behavior: scrollBehavior() });
    }
    panel.focus({ preventScroll: true });
  });
}

function selectEdge(adjacencyId: string): void {
  const edge = draft.value?.adjacencies.find(item => item.id === adjacencyId);
  if (!edge || choosing.value) return;
  connection.clear();
  selectedNodeId.value = edge.leftNodeId;
  selectedAdjacencyId.value = edge.id;
  endpointView.value = "left";
  revealPair();
}

function selectNode(nodeId: string): void {
  if (choosing.value) {
    connection.choose(nodeId);
    return;
  }
  connection.clear();
  selectedNodeId.value = nodeId;
  const touches = (edge: IbgpAdjacency) => edge.leftNodeId === nodeId || edge.rightNodeId === nodeId;
  const adjacency = selectedAdjacency.value && touches(selectedAdjacency.value)
    ? selectedAdjacency.value : draft.value?.adjacencies.find(touches);
  selectedAdjacencyId.value = adjacency?.id ?? null;
  if (adjacency) {
    endpointView.value = adjacency.rightNodeId === nodeId ? "right" : "left";
    revealPair();
  }
}

function makeClientAdjacencyId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const fallback = `${Date.now().toString(36)}_${(adjacencySequence += 1).toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `ibgp_adj_${(uuid ?? fallback).replaceAll("-", "").slice(0, 24)}`;
}

function connectPair(source: string, target: string): void {
  if (!draft.value || saving.value || source === target) return;
  selectedNodeId.value = source;
  const existing = draft.value.adjacencies.find(item =>
    (item.leftNodeId === source && item.rightNodeId === target)
    || (item.leftNodeId === target && item.rightNodeId === source));
  if (existing) {
    // The editor uses the stored A/B order, even when the gesture started on B.
    connection.clear();
    selectedAdjacencyId.value = existing.id;
    endpointView.value = existing.rightNodeId === source ? "right" : "left";
    revealPair();
    return;
  }
  const id = makeClientAdjacencyId();
  markDraftDirty();
  const adjacency: IbgpAdjacency = {
    id,
    leftNodeId: source,
    rightNodeId: target,
    enabled: true,
    leftSessionId: `${id}_left`,
    rightSessionId: `${id}_right`,
  };
  draft.value.adjacencies.push(adjacency);
  ensureAdjacencySessions(adjacency);
  selectedAdjacencyId.value = adjacency.id;
  endpointView.value = "left";
  revealPair();
}

function removeConnection(adjacency: IbgpAdjacency): void {
  if (!draft.value) return;
  connection.clear();
  markDraftDirty();
  draft.value.adjacencies = draft.value.adjacencies.filter(
    (item) => item.id !== adjacency.id,
  );
  delete sessionDrafts.value[adjacency.leftSessionId];
  delete sessionDrafts.value[adjacency.rightSessionId];
  if (selectedAdjacencyId.value === adjacency.id)
    selectedAdjacencyId.value = draft.value.adjacencies[0]?.id ?? null;
}

function updateSessionDraft(sessionId: string, session: BgpSession): void {
  if (!draft.value) return;
  markDraftDirty();
  const previous = sessionDrafts.value[sessionId];
  sessionDrafts.value[sessionId] = session;
  if (previous?.localAddress === session.localAddress) return;
  const member = draft.value.members.find((item) => item.nodeId === session.nodeId);
  if (member) setMemberAddress(member, sessionDrafts.value, session.localAddress ?? "");
}

function openPolicyAction(
  sessionId: string,
  family: AddressFamily,
  direction: "import" | "export",
): void {
  policyActionContext.value = { sessionId, family, direction };
  policyActionDialog.value?.open(family, direction);
}

function insertPolicyFunction(resource: PolicyFunction, revision: number | null): void {
  const context = policyActionContext.value;
  const session = context ? sessionDrafts.value[context.sessionId] : null;
  if (!session || !context) return;
  const { family, direction } = context;
  const channel = session.channels[family];
  const policyKey = direction === "import" ? "importPolicy" : "exportPolicy";
  channel[policyKey] = insertFunction(channel[policyKey], resource.id);
  if (revision != null) inventoryRevision.value = revision;
  if (inventorySnapshot.value) {
    const functions = inventorySnapshot.value.functions.filter(item => item.id !== resource.id);
    inventorySnapshot.value = { ...inventorySnapshot.value, functions: [...functions, resource] };
  }
  if (revision == null) conflict.value = true;
  policyActionContext.value = null;
}

const previewSignature = computed(() => {
  if (!draft.value) return null;
  const { layout: _layout, ...domain } = draft.value;
  return JSON.stringify({ ...domain, sessionUpdates: Object.values(sessionDrafts.value) });
});

function invalidateReview(): void {
  previewAbort?.abort();
  previewError.value = "";
  reviewed.value = null;
  previewValid.value = null;
  previewSides.value = [];
}

async function runPreview(): Promise<void> {
  if (!mounted || !draft.value || conflict.value || saving.value) return;
  const signature = previewSignature.value;
  if (!signature) return;
  const domainId = selectedDomainId.value;
  const revision = inventoryRevision.value;
  reviewed.value = null;
  previewValid.value = null;
  previewPending.value = true;
  previewError.value = "";
  // Drop an older, slower check as soon as the draft changes. The service also
  // binds the returned ticket to the inventory revision.
  previewAbort?.abort();
  const controller = new AbortController();
  previewAbort = controller;
  try {
    const response = await api<IbgpDomainPreviewResponse>("/api/ibgp-domains/preview", {
      method: "POST", body: JSON.stringify({ ...domainPayload(draft.value), inventoryRevision: revision }), mutationWait: false, signal: controller.signal,
    });
    if (!mounted || controller.signal.aborted || previewAbort !== controller) return;
    if (signature !== previewSignature.value || domainId !== selectedDomainId.value || revision !== inventoryRevision.value) return;
    if (response.valid && (response.inventoryRevision !== revision || !response.previewId || !response.candidateHash
      || response.affectedNodeIds.some(id => !response.configs?.some(item => item.nodeId === id && item.validation.ok))
      || response.configs?.some(item => !item.validation.ok))) {
      throw new Error("缺少当前域的完整预检凭据或受影响节点检查结果，请重新预检。");
    }
    // Keep typed credentials and unsaved fields. The normalized candidate lives only in the reviewed snapshot.
    reviewed.value = { signature, response };
    previewSides.value = response.sides;
    previewValid.value = response.valid;
  } catch (cause) {
    if (controller.signal.aborted) return;
    if (!mounted || signature !== previewSignature.value || domainId !== selectedDomainId.value || revision !== inventoryRevision.value) return;
    previewValid.value = false;
    previewError.value = cause instanceof Error ? cause.message : "iBGP 两端配置预检失败";
    if (cause instanceof ApiError && cause.code === "STATE_CONFLICT") {
      conflict.value = true;
      closeReview();
    }
  } finally {
    if (previewAbort === controller) {
      previewAbort = null;
      previewPending.value = false;
    }
  }
}
function beforeUnload(event: BeforeUnloadEvent): void {
  if (draftDirty.value || saving.value) { event.preventDefault(); event.returnValue = ""; }
}
function confirmLeave(logout = false): boolean {
  return !saving.value && (!draftDirty.value || window.confirm(logout
    ? "退出登录会丢弃尚未应用的 iBGP 修改，是否继续？"
    : "当前 iBGP 域有未应用修改，是否离开？草稿会保留在当前页面中。"));
}
defineExpose({ confirmLeave });

watch(previewSignature, invalidateReview);
watch([selectedAdjacencyId, selectedNodeId], () => { endpointView.value = selectedAdjacency.value?.rightNodeId === selectedNodeId.value ? "right" : "left"; });
watch(
  sessionDrafts,
  () => {
    if (!suppressDraftDirty) draftDirty.value = true;
  },
  { deep: true, flush: "sync" },
);

onMounted(() => {
  mounted = true;
  window.addEventListener("beforeunload", beforeUnload);
});
onBeforeUnmount(() => {
  mounted = false;
  comparisonController?.abort();
  lifetime.abort();
  window.removeEventListener("beforeunload", beforeUnload);
  previewAbort?.abort();
});
</script>

<template>
  <section ref="workspace" class="ibgp-workspace" aria-labelledby="ibgpTitle">
    <div class="section-heading ibgp-heading">
      <div>
        <h2 id="ibgpTitle">iBGP 管理</h2>
        <p v-if="draft" class="section-note">从节点的加号拖出连线，点击已有连线编辑两端会话。</p>
      </div>
      <div v-if="draft" class="ibgp-toolbar" role="region" aria-label="iBGP 配置操作" :inert="loading">
        <select
          v-if="domains.length"
          :disabled="saving"
          :value="selectedDomainId ?? ''"
          aria-label="选择 iBGP 域"
          @change="handleDomainSelect"
        >
          <option value="" disabled>选择已有域</option>
          <option v-for="domain in domains" :key="domain.id" :value="domain.id">
            {{ domain.name }} · AS{{ domain.asn }}
          </option>
        </select>
        <button class="secondary-button" type="button" :disabled="saving" @click="newDomain">
          <UiIcon name="plus" :size="16" />新建域
        </button>
        <button
          v-if="selectedDomainId"
          class="text-danger-button"
          type="button"
          :disabled="saving"
          @click="removeDomain"
        >
          删除
        </button>
        <button class="primary-button" type="button" :disabled="saving || previewPending || conflict || layoutSaving"
          :aria-label="saving ? '正在保存' : draftDirty ? '保存域 · 有未保存修改' : '保存域'"
          title="保存前将预检并显示受影响的节点" @click="openReview">
          <UiIcon name="check" :size="16" />{{ saving ? "正在保存" : "保存域" }}
        </button>
      </div>
    </div>
    <div v-if="draft" class="ibgp-stage">
      <ProtocolWorkflow label="iBGP 配置步骤" :steps="workflowSteps" :disabled="saving" @select="focusWorkflowStep" />
      <div class="protocol-context-strip" role="status">
        <span>{{ configuredMemberCount }} 个域成员</span>
        <span class="status-pill" :class="draftDirty || !selectedDomainId ? 'unknown' : 'online'">
          {{ draftDirty ? '有未保存修改' : selectedDomainId ? '已保存' : '新域 · 尚未应用' }}
        </span>
      </div>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <section v-if="conflict" class="ibgp-status-notice" role="alert">
      <p>库存已变化，当前双端草稿已保留。请读取最新配置，对比后重新预检。</p>
      <button class="secondary-button" type="button" @click="compareLatest">加载最新版本并对比</button>
      <template v-if="latestContext">
        <p>本地：{{ draft?.name }} · {{ draft?.adjacencies.length }} 条邻接；最新：{{ comparedDomain?.name ?? '域已删除' }} · {{ comparedDomain?.adjacencies.length ?? 0 }} 条邻接</p>
        <button class="secondary-button" type="button" @click="rebaseDraft(true)">采用最新配置</button>
        <button class="secondary-button" type="button" @click="rebaseDraft(false)">保留本地草稿并重新预检</button>
      </template>
    </section>
    <dialog ref="reviewDialog" class="editor-dialog form-dialog ibgp-review-dialog" aria-labelledby="ibgpReviewTitle" @cancel.prevent="closeReview">
      <FormHeader title-id="ibgpReviewTitle" title="保存前预检" icon="network" :busy="saving" @close="closeReview">
        iBGP 只检查和下发生成配置发生变化的节点。
      </FormHeader>
      <div class="form-body">
        <p v-if="previewError" class="form-error" role="alert">{{ previewError }}</p>
        <p v-if="previewPending" class="ibgp-status-notice" role="status">正在检查实际受影响节点的候选配置…</p>
        <template v-else-if="reviewed">
          <div class="ibgp-review-affected">
            <strong>受影响节点 {{ reviewed.response.affectedNodeIds.length }}</strong>
            <div v-if="reviewed.response.configs?.length" class="ibgp-review-node-list">
              <span v-for="item in reviewed.response.configs" :key="item.nodeId">{{ item.nodeName }}</span>
            </div>
            <p v-else>未检测到节点配置变化，本次只保存 iBGP 域元数据。</p>
          </div>
          <div v-if="reviewed.response.configs?.length" class="ibgp-review-list">
            <details v-for="item in reviewed.response.configs" :key="item.nodeId">
              <summary>{{ item.nodeName }} · {{ item.validation.ok ? '预检通过' : '预检失败' }}</summary>
              <p v-if="!item.validation.ok" class="form-error">{{ item.validation.stderr || item.validation.stdout }}</p>
              <pre>{{ item.diff || "配置无变化" }}</pre>
              <details v-if="item.config">
                <summary>查看节点候选配置</summary>
                <pre>{{ item.config }}</pre>
              </details>
            </details>
          </div>
        </template>
      </div>
      <div class="dialog-actions form-footer">
        <button class="secondary-button" type="button" :disabled="saving" @click="closeReview">{{ previewPending ? '取消预检' : '取消' }}</button>
        <button class="primary-button" type="button" :disabled="saving || previewPending || !reviewed || !previewValid || conflict" @click="applyReviewedDomain">{{ saving ? '正在应用' : `确认应用${reviewed ? ` · ${reviewed.response.affectedNodeIds.length} 个节点` : ''}` }}</button>
      </div>
    </dialog>
    <p v-if="saving" class="ibgp-status-notice" role="status">正在串行检查并应用各节点配置，请保持页面打开；单个节点失败会明确标记并尝试回滚。</p>
    <section v-if="deploymentResult" class="ibgp-status-notice" role="status">
      <p>{{ deploymentResult.applied ? '应用完成' : '应用未完成' }}</p>
      <p v-for="item in deploymentResult.nodeResults ?? []" :key="item.nodeId">
        {{ nodes.find(node => node.id === item.nodeId)?.name ?? item.nodeId }} ·
        {{ item.phase === 'preflight' ? '预检' : item.phase === 'rollback' ? '回滚' : item.phase === 'apply' ? '应用' : '处理' }} ·
        {{ item.status === 'success' ? '成功' : item.status === 'rolled_back' ? '已回滚' : item.status === 'unknown' ? '结果未知' : item.status === 'not_attempted' ? '未执行' : '失败' }}
        <template v-if="item.code"> · {{ item.code }}</template>
        <template v-if="item.error"> · {{ item.error }}</template>
      </p>
    </section>
    <div v-if="loading" class="empty-state" role="status">正在加载 iBGP 域…</div>
    <div v-else-if="!draft && error" class="domain-empty">
      <UiIcon name="warning" :size="28" />
      <button class="secondary-button" type="button" @click="reloadKey++">重新加载 iBGP 域</button>
    </div>
    <div v-else-if="!draft" class="domain-empty">
      <div class="domain-illustration" aria-hidden="true">
        <UiIcon name="server" :size="25" /><i></i><UiIcon name="network" :size="33" /><i></i><UiIcon name="server" :size="25" />
      </div>
      <h3>还没有 iBGP 域</h3>
      <p>先设置域名称和内部 ASN，再在拓扑中连接受管节点。<br>新增节点默认不建立会话。</p>
      <button class="primary-button" type="button" @click="newDomain">
        <UiIcon name="plus" :size="16" />新建域
      </button>
    </div>
    <div v-else class="ibgp-layout" :class="{ 'has-pair': !!selectedAdjacency, 'compare-endpoints': endpointView === 'both' }" :inert="saving || undefined">
      <section class="ibgp-canvas-panel">
        <div class="ibgp-domain-strip" tabindex="-1">
          <div class="field">
            <label for="ibgpName">域名称</label
            ><input id="ibgpName" v-model.trim="draft.name" maxlength="80" @input="markDraftDirty" />
          </div>
          <div class="field">
            <label for="ibgpAsn">内部 ASN</label
            ><input
              id="ibgpAsn"
              v-model.number="draft.asn"
              type="number"
              min="1"
              max="4294967295"
              @input="markDraftDirty"
            />
          </div>
        </div>
        <div class="ibgp-connection-panel" :class="{ choosing }" tabindex="-1">
          <div class="panel-head">
            <div>
              <h3><UiIcon name="network" :size="18" />iBGP 拓扑</h3>
              <small>{{ canvasNodes.length }} 个节点 · {{ draft.adjacencies.length }} 条连接</small>
            </div>
            <div class="ibgp-map-actions">
              <button v-if="selectedDomainId" class="secondary-button" type="button" :disabled="layoutSaving" @click="saveLayout()">
                {{ layoutSaving ? "保存中" : "保存位置" }}
              </button>
              <button class="secondary-button" type="button" :disabled="draft.members.length < 2" @click="connection.start">
                <UiIcon name="plus" :size="16" />添加连接
              </button>
            </div>
          </div>
          <ConnectionBar v-if="connectionStep !== 'idle'" protocol="ibgp" :step="connectionStep"
            :from="from?.name" :to="to?.name" @change="connection.change" @cancel="connection.clear" @edit="revealPair" />
          <div v-else class="ibgp-map-hint">
            <span v-if="canvasNodes.length < 2">建立连接需要至少两个受管节点。</span>
            <template v-else>
              <span class="ibgp-desktop-hint">点击“添加连接”后，在拓扑中依次选择端点 A 和端点 B。</span>
              <span class="ibgp-touch-hint">点加号再选另一端，或直接从加号拖出连线。</span>
            </template>
          </div>
        </div>
        <div ref="canvas" class="ibgp-canvas topology-surface" :class="{ 'choosing-endpoint': choosing, zoomed: scale > 1 }" v-on="viewportEvents"
          tabindex="0" role="group" aria-label="iBGP 拓扑画布" aria-describedby="ibgp-canvas-help"
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home 0 - =">
          <span id="ibgp-canvas-help" class="topology-key-help">方向键平移，按住 Shift 加快。加减键缩放，0 或 Home 显示全部节点，Tab 选择节点与操作。</span>
          <div class="topology-world" :style="worldStyle">
            <svg class="ibgp-edges" aria-hidden="true">
              <g v-for="edge in draft.adjacencies" :key="edge.id" data-edge
                :class="{ chosen: edge.id === selectedAdjacency?.id, disabled: !edge.enabled }"
                @click.stop="selectEdge(edge.id)">
                <line v-bind="edgeCoordinates(edge)" />
                <line class="edge-hit" v-bind="edgeCoordinates(edge)" />
              </g>
            </svg>
            <button v-for="node in canvasNodes" :key="node.id"
              class="ibgp-node" :data-topology-node="node.id"
              :title="node.name + (choosing ? ' · 选择端点' : ' · 点击查看，拖动移位')"
              :class="{
                selected: !choosing && selectedNodeId === node.id,
                'connect-source': choosing && firstNode === node.id,
                'connect-target': choosing && firstNode !== node.id,
              }"
              type="button"
              :style="{ left: layoutForId(node.id).x + 'px', top: layoutForId(node.id).y + 'px' }"
              @pointerdown.stop="startDrag($event, node.id)" @pointermove.stop="dragNode"
              @pointerup.stop="stopDrag" @pointercancel.stop="stopDrag" @lostpointercapture.stop="stopDrag"
              @click="shouldSelect($event, node.id) && selectNode(node.id)">
              <span v-if="firstNode === node.id" class="ibgp-node-endpoint-badge ibgp-node-endpoint-a">A</span>
              <span v-else-if="secondNode === node.id" class="ibgp-node-endpoint-badge ibgp-node-endpoint-b">B</span>
              <strong>{{ node.name }}</strong>
              <small>{{ node.address || "待设置 IGP 地址" }}</small>
              <span>{{ node.connectionCount }} 条连接</span>
            </button>
            <TopologyConnector :nodes="canvasNodes" :position="position" :offset="72" :half-height="34" :from="choosing ? firstNode : null"
              :disabled="!active || saving || !!dragging" @choose="connection.port" @connect="connection.connect" />
          </div>
          <TopologyControls :minimum="minimumScale" protocol="ibgp" :scale="scale" :nodes="canvasNodes" :choosing="choosing" :first="firstNode" :links="linkChoices"
            @zoom="zoom" @center="center" @locate="locateNode" @edit="selectEdge" />
        </div>
      </section>

      <section v-if="selectedAdjacency" class="ibgp-pair-workspace" tabindex="-1" aria-label="双端会话配置">
        <button class="secondary-button ibgp-mobile-back" type="button" @click="canvas?.scrollIntoView({ block: 'center', behavior: scrollBehavior() })">
          <UiIcon name="back" :size="16" />返回拓扑
        </button>
        <div class="subsection-head ibgp-pair-heading">
          <div class="pair-title">
            <h3>双端会话配置</h3>
            <label class="compact-toggle"><span>启用当前连接</span><input v-model="selectedAdjacency.enabled" type="checkbox" @change="markDraftDirty" /><i aria-hidden="true" /></label>
            <button class="text-danger-button" type="button" @click="removeConnection(selectedAdjacency)">移除连接</button>
          </div>
          <div class="ibgp-pair-status">
            <span :class="['ibgp-status', endpointStatus(leftSession).tone]"><i />{{ leftNode?.name }}：{{ endpointStatus(leftSession).label }}</span>
            <span :class="['ibgp-status', endpointStatus(rightSession).tone]"><i />{{ rightNode?.name }}：{{ endpointStatus(rightSession).label }}</span>
            <button class="secondary-button compact-button" type="button" :disabled="endpointsPending" @click="refreshEndpoints">
              {{ endpointsPending ? "正在读取" : "刷新双端状态" }}
            </button>
          </div>
          <ul v-if="endpointFailures.length" class="ibgp-runtime-errors" aria-label="双端读取失败" role="status">
            <li v-for="item in endpointFailures" :key="item.nodeId">
              {{ nodes.find(node => node.id === item.nodeId)?.name ?? item.nodeId }} · {{ item.error }}
            </li>
          </ul>
          <div class="ibgp-pair-jump" role="group" aria-label="选择编辑端点">
            <button class="secondary-button compact-button" type="button" :aria-pressed="endpointView === 'left'" @click="focusPairSide('left')">编辑 {{ leftNode?.name }}</button>
            <button class="secondary-button compact-button" type="button" :aria-pressed="endpointView === 'right'" @click="focusPairSide('right')">编辑 {{ rightNode?.name }}</button>
            <button class="secondary-button compact-button" type="button" :aria-pressed="endpointView === 'both'" @click="endpointView = 'both'">同时查看双端</button>
          </div>
          <span v-if="previewPending || previewValid !== null"
            :class="{
              'preview-valid': previewValid,
              'preview-invalid': previewValid === false,
            }"
            >{{
              previewPending
                ? "正在预检当前草稿"
                : previewValid === true
                  ? "草稿预检通过"
                  : previewValid === false
                    ? "候选配置有误"
                    : "等待预检"
            }}</span
          >
        </div>
        <p v-if="previewError" class="form-error" role="alert">
          {{ previewError }}
        </p>
        <p class="protocol-help">切换端点会保留草稿。导入为从对端接收，导出为向对端发布。</p>
        <div class="ibgp-session-grid" :class="{ 'single-side': endpointView !== 'both' }">
          <div v-if="leftSession && leftPeer && leftNode" v-show="endpointView !== 'right'" ref="leftSideColumn" class="ibgp-side-column">
            <IbgpSessionSideEditor ref="leftEditor" :key="leftSession.id"
              :model-value="leftSession"
              side="left"
              :node-name="leftNode.name"
              :peer="leftPeer"
              :defines="inventoryDefines"
              :functions="inventoryFunctions"
              :filters="inventoryFilters"
              @dirty="markDraftDirty"
              @update:model-value="updateSessionDraft(selectedAdjacency.leftSessionId, $event)"
              @open-policy-action="
                openPolicyAction(
                  selectedAdjacency.leftSessionId,
                  $event.family,
                  $event.direction,
                )
              "
            />
            <IbgpCandidatePreview :node-name="leftNode.name" :preview="leftPreview" :pending="previewPending" />
          </div>

          <div v-if="rightSession && rightPeer && rightNode" v-show="endpointView !== 'left'" ref="rightSideColumn" class="ibgp-side-column">
            <IbgpSessionSideEditor ref="rightEditor" :key="rightSession.id"
              :model-value="rightSession"
              side="right"
              :node-name="rightNode.name"
              :peer="rightPeer"
              :defines="inventoryDefines"
              :functions="inventoryFunctions"
              :filters="inventoryFilters"
              @dirty="markDraftDirty"
              @update:model-value="updateSessionDraft(selectedAdjacency.rightSessionId, $event)"
              @open-policy-action="
                openPolicyAction(
                  selectedAdjacency.rightSessionId,
                  $event.family,
                  $event.direction,
                )
              "
            />
            <IbgpCandidatePreview :node-name="rightNode.name" :preview="rightPreview" :pending="previewPending" />
          </div>
        </div>
        <p v-if="!leftSession || !rightSession" class="field-help">
          正在生成双方会话草稿…
        </p>
      </section>
      <section v-else class="ibgp-choices">
        <h3>{{ firstNode ? "选择另一端" : "从节点发起连接" }}</h3>
        <p v-if="canvasNodes.length < 2">建立连接需要至少两个受管节点。</p>
        <p v-else>{{ firstNode ? "已选 " + from?.name + "，选择另一端后可编辑双端会话。" : "点击起点和终点，或直接在拓扑中连线。" }}</p>
        <div class="ibgp-choice-list">
          <button v-for="node in canvasNodes" :key="node.id" type="button"
            :disabled="node.id === firstNode || canvasNodes.length < 2" @click="connection.choose(node.id)">
            <UiIcon name="server" /><span><strong>{{ node.name }}</strong><small>{{ node.address || '待设置 IGP 地址' }}</small></span>
            <UiIcon :name="node.id === firstNode ? 'check' : 'forward'" :size="16" />
          </button>
        </div>
      </section>
    </div>
  </section>
  <PolicyActionDialog
    ref="policyActionDialog"
    :local-asn="draft?.asn ?? null"
    :node-id="policySession?.nodeId ?? null"
    :inventory="currentInventory" :inventory-revision="inventoryRevision" :conflict="conflict"
    @conflict="conflict = true" @saved="insertPolicyFunction"
  />
</template>

<style src="./workspace.css"></style>
