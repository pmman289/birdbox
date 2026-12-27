<script setup lang="ts">
import "./layout.css";
import IbgpReviewDialog from "./IbgpReviewDialog.vue";
import { useIbgpReview } from "./use-ibgp-review";
import { useIbgpDomainList } from "./use-ibgp-domain-list";
import { useIbgpChanges } from "./use-ibgp-changes";
import { useIbgpLayout } from "./use-ibgp-layout";
import { scrollBehavior } from "../shared/motion";
import UiIcon from "../shared/UiIcon.vue";
import { useConnectionSelection } from "../topology/use-connection-selection";
import ConnectionBar from "../topology/ConnectionBar.vue";
import RouterGlyph from "../topology/RouterGlyph.vue";
import TopologyConnector from "../topology/TopologyConnector.vue";
import TopologyControls from "../topology/TopologyControls.vue";
import { SECRET_PLACEHOLDER } from "@birdbox/contracts/credential-fields";
import { appliedAdjacency, appliedSession, useIbgpRuntime } from "./use-ibgp-runtime";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";

import type { IbgpDomainListResponse, IbgpPreviewSide } from "@birdbox/contracts/api";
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
import { dispatchToast } from "../shared/events";
import { cloneReactive } from "../shared/clone-reactive";
import { uniqueBirdName } from "../shared/resource-names";
import IbgpIsolatedMembers from "./IbgpIsolatedMembers.vue";
import { canvasMembers, configuredSessions, ibgpFormKey, isolatedMembers, setMemberAddress } from "./domain-draft";
import { ibgpNeighborAddress } from "@birdbox/contracts/ibgp-address";
import { useIbgpCanvas } from "./use-ibgp-canvas";
import IbgpCandidatePreview from "./IbgpCandidatePreview.vue";
import ProtocolWorkflow from "../shared/ProtocolWorkflow.vue";
import { insertFunction } from "../sessions/channel-policy";
import PolicyActionDialog from "../sessions/PolicyActionDialog.vue";
import { defaultBgpOptions, defaultChannel } from "../sessions/session-draft";
import IbgpConflictComparison from "./IbgpConflictComparison.vue";
import IbgpSessionSideEditor from "./IbgpSessionSideEditor.vue";
import IbgpPairSummary, { type PairField } from "./IbgpPairSummary.vue";
import type { IbgpFocus } from "../shared/events";

const { dashboard } = useDashboardStore();
const selectedDomainId = ref<string | null>(null);
const selectedNodeId = ref<string | null>(null);
const selectedAdjacencyId = ref<string | null>(null);
const leftEditor = useTemplateRef<InstanceType<typeof IbgpSessionSideEditor>>("leftEditor");
const rightEditor = useTemplateRef<InstanceType<typeof IbgpSessionSideEditor>>("rightEditor");
const endpointView = ref<"left" | "right" | "both">("left");
const workspace = ref<HTMLElement | null>(null);
const pairSummary = useTemplateRef<InstanceType<typeof IbgpPairSummary>>("pairSummary");
const reviewDialog = useTemplateRef<InstanceType<typeof IbgpReviewDialog>>("reviewDialog");
const draft = ref<IbgpDomain | null>(null);
const sessionDrafts = ref<Record<string, BgpSession>>({});
const removedMemberIds = ref(new Set<string>());
const removedConnections = new Map<string, IbgpAdjacency>();
const pairKey = (a: string, b: string) => JSON.stringify([a, b].sort());
const saving = ref(false);
const draftDirty = ref(false);
const leftSideColumn = ref<HTMLElement | null>(null);
const rightSideColumn = ref<HTMLElement | null>(null);
const props = defineProps<{ active: boolean; focusTarget?: IbgpFocus }>();
const emit = defineEmits<{ focused: [] }>();
const policyActionDialog = ref<InstanceType<typeof PolicyActionDialog> | null>(
  null,
);
const policyActionContext = ref<{
  sessionId: string;
  family: AddressFamily;
  direction: "import" | "export";
} | null>(null);
let adjacencySequence = 0;
let cleanForm = "";

const { pending: layoutSaving, save: saveLayout } = useIbgpLayout({
  selectedId: () => selectedDomainId.value,
  draft: () => draft.value,
  stored: id => domains.value.find(item => item.id === id),
  blocked: () => saving.value || loading.value,
  report: message => { error.value = message; },
});
const domainState = useIbgpDomainList({
  active: () => props.active,
  canReload: () => !draftDirty.value && !saving.value && !layoutSaving.value,
  select() {
    const existing = domains.value.find(domain => domain.id === selectedDomainId.value);
    if (existing) selectDomain(existing.id, true);
    else if (draft.value && !selectedDomainId.value) newDomain();
    else if (domains.value[0]) selectDomain(domains.value[0].id, true);
    else if (draft.value) newDomain();
  },
});
const {
  domains, inventoryRevision, inventorySnapshot, loading, error, conflict, latestContext,
  compareLatest, comparisonError, comparing, reloadKey,
} = domainState;
const comparedDomain = computed(() =>
  latestContext.value?.inventory.ibgpDomains.find(item => item.id === (selectedDomainId.value || draft.value?.id)));
const review = useIbgpReview({
  active: () => props.active,
  blocked: () => saving.value || loading.value || conflict.value,
  draft: () => draft.value,
  selectedId: () => selectedDomainId.value,
  revision: () => inventoryRevision.value,
  sessions: () => sessionDrafts.value,
  stored: storedDomain,
  removed: () => removedMemberIds.value,
  conflict() {
    conflict.value = true;
    closeReview();
  },
});
const { configured, reviewed, pending: previewPending, error: previewError, sides: previewSides } = review;
const previewValid = computed(() => reviewed.value?.valid ?? (previewError.value ? false : null));
const { apply: applyReviewedDomain, remove: removeDomain, deploymentResult } = useIbgpChanges({
  saving, state: domainState, review,
  dirty: () => draftDirty.value,
  draft: () => draft.value,
  selectedId: () => selectedDomainId.value,
  blocked: () => layoutSaving.value || !props.active,
  accept: acceptSavedDomains,
  saveLayout,
  close: closeReview,
  changed() {
    window.dispatchEvent(new CustomEvent("birdbox:dashboard-selection", { detail: { nodeId: selectedNodeId.value, peerId: null } }));
  },
});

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
watch(() => props.active, active => {
  if (!active) {
    connection.clear();
    closeReview();
  }
});

const appliedDomain = computed(() => selectedDomainId.value ? storedDomain(selectedDomainId.value) : undefined);
const liveAdjacency = computed(() => appliedAdjacency(appliedDomain.value, selectedAdjacency.value));
const { refresh: refreshEndpoints, status: endpointStatus, pending: endpointsPending, failures: endpointFailures } =
  useIbgpRuntime(() => props.active && !loading.value, liveAdjacency, inventoryRevision);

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
  const remoteSession = sessionDrafts.value[remoteSessionId];
  const localAddress = session.localAddress ?? domain.members.find(member => member.nodeId === session.nodeId)?.address ?? "";
  return {
    id: session.peerId,
    nodeId: session.nodeId,
    name: remoteNode?.name ?? remoteNodeId,
    address: ibgpNeighborAddress(remoteSession?.localAddress ?? remote.address, localAddress, session.bgp.interface),
    asn: domain.asn,
    port: remoteSession?.localPort ?? remoteNode?.listenPort ?? 179,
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
const endpointRows = computed(() => (["left", "right"] as const).map(side => {
  const live = appliedSession(appliedDomain.value?.id ?? "", liveAdjacency.value, currentInventory.value?.sessions ?? [], side);
  const edited = selectedPairSessions.value[side];
  const node = side === "left" ? leftNode.value : rightNode.value;
  const notes: string[] = [];
  if (edited && live) {
    if (edited.protocolName !== live.protocolName) notes.push("协议名改为 " + (edited.protocolName || "空"));
    if (edited.enabled !== live.enabled) notes.push(edited.enabled ? "启用会话" : "停用会话");
  }
  const state = conflict.value && live ? { label: "状态待核对", tone: "status-warning" } : endpointStatus(live);
  return { side, node, protocol: live?.protocolName, state, changes: notes.join(" · ") };
}));
// The map is a draft. Only the selected, applied pair has a runtime
// observation, so never infer reachability for the surrounding links.
const pairEstablished = computed(() => !!liveAdjacency.value?.enabled &&
  endpointRows.value.every(row => row.state.tone === "status-established"));
const pairWarning = computed(() => endpointRows.value.some(row => row.state.tone === "status-warning"));
const editingNodeId = computed(() => {
  if (choosing.value) return null;
  if (!selectedAdjacency.value) return selectedNodeId.value;
  return endpointView.value === "right" ? selectedAdjacency.value.rightNodeId : selectedAdjacency.value.leftNodeId;
});
function inPair(id: string): boolean {
  return selectedAdjacency.value?.leftNodeId === id || selectedAdjacency.value?.rightNodeId === id;
}
function editing(id: string): boolean {
  return editingNodeId.value === id || (endpointView.value === "both" && inPair(id));
}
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

function markClean(): void {
  cleanForm = review.formKey.value;
  draftDirty.value = false;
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

async function inspectPairField(side: "left" | "right", field: PairField) {
  if (endpointView.value !== "both") endpointView.value = side;
  await nextTick();
  const editor = side === "left" ? leftEditor.value : rightEditor.value;
  await editor?.jumpToField(field);
}

const isolated = computed(() => draft.value ? isolatedMembers(draft.value, appliedDomain.value) : []);
const pendingRemovals = computed(() => {
  if (!removedMemberIds.value.size) return [];
  const names = new Map(nodes.value.map(node => [node.id, node.name]));
  return isolated.value.filter(item => removedMemberIds.value.has(item.nodeId))
    .map(({ nodeId }) => names.has(nodeId) ? names.get(nodeId) + " (" + nodeId + ")" : nodeId);
});

function toggleRemoval(id: string) {
  if (saving.value || !isolated.value.some(member => member.nodeId === id)) return;
  if (!removedMemberIds.value.delete(id)) removedMemberIds.value.add(id);
}
const memberIds = computed(() => new Set(configured.value?.members.map(member => member.nodeId)));
const configuredMemberCount = computed(() => memberIds.value.size);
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
  position, center, zoom, scale, overview, viewportEvents, minimum: minimumScale, worldStyle, gridStyle, focusPoint,
} = useIbgpCanvas(canvas, draft, nodes,
  () => !props.active || loading.value || saving.value || layoutSaving.value || choosing.value,
  nodeId => void saveLayout(nodeId),
);

// Keep a full, selectable address outside the scaled canvas, including when
// a node is located via the keyboard or the node selector.
const inspectedNodeId = ref<string | null>(null);
const inspectedNode = computed(() => {
  const id = inspectedNodeId.value ?? editingNodeId.value ?? firstNode.value;
  return canvasNodes.value.find(node => node.id === id) ?? canvasNodes.value[0];
});
watch([draft, editingNodeId, firstNode], () => { inspectedNodeId.value = null; });

function locateNode(id: string): void {
  inspectedNodeId.value = id;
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
      currentInventory.value ? {
        ...currentInventory.value,
        sessions: [...currentInventory.value.sessions, ...Object.values(sessionDrafts.value).filter(session => session.nodeId === nodeId)],
      } : {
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

function selectDomain(domainId: string, reload = false): void {
  const domain = domains.value.find((item) => item.id === domainId);
  if (!domain) return;
  if (domain.id === selectedDomainId.value && !reload) return;
  if (!confirmDiscardDraft()) return;
  const sameDomain = selectedDomainId.value === domainId;
  const keepPair = sameDomain ? (storedDomain(domain.id) ?? domain).adjacencies.find(edge => edge.id === selectedAdjacencyId.value) : undefined;
  resetReview();
  selectedDomainId.value = domainId;
  const saved = storedDomain(domain.id) ?? domain;
  draft.value = clone({ ...saved, layout: domain.layout });
  draft.value.members = canvasMembers(nodes.value, saved.members);
  // After applying a new connection, read both of its newly published
  // endpoints. Picking the first edge would switch the user to another pair.
  const initial = keepPair ?? saved.adjacencies[0];
  selectedNodeId.value = keepPair && selectedNodeId.value === keepPair.rightNodeId
    ? keepPair.rightNodeId : initial?.leftNodeId ?? draft.value.members[0]?.nodeId ?? null;
  selectedAdjacencyId.value = initial?.id ?? null;
  const authoritativeSessions = inventorySnapshot.value?.sessions
    ?? dashboard.value?.inventory.sessions
    ?? [];
  sessionDrafts.value = Object.fromEntries(
    authoritativeSessions.filter(session => session.managedBy?.domainId === domainId)
      .map(session => [session.id, clone(session)]),
  );
  for (const adjacency of draft.value.adjacencies) ensureAdjacencySessions(adjacency);
  markClean();
  connection.clear();
}

function newDomain(): void {
  if (!confirmDiscardDraft()) return;
  resetReview();
  selectedDomainId.value = null;
  draft.value = makeDraft();
  selectedNodeId.value = draft.value.members[0]?.nodeId ?? null;
  selectedAdjacencyId.value = null;
  sessionDrafts.value = {};
  connection.clear();
  markClean();
}

function resetReview(): void {
  removedMemberIds.value.clear();
  removedConnections.clear();
  domainState.clearConflict();
  review.invalidate();
  deploymentResult.value = null;
  closeReview();
}

function rebaseDraft(useLatest: boolean): void {
  const context = latestContext.value;
  if (!context || !draft.value) return;
  const latest = comparedDomain.value;
  const previousMembers = memberIds.value;
  domainState.adopt(context);
  review.invalidate();
  if (useLatest) {
    draftDirty.value = false;
    if (latest) selectDomain(latest.id, true);
    else newDomain();
  } else if (latest) {
    const latestSessions = Object.fromEntries(context.inventory.sessions.map(session => [session.id, session]));
    cleanForm = ibgpFormKey(latest, configuredSessions(latest, latestSessions));
    selectedDomainId.value = latest.id;
    const retained = new Set(latest.members.map(member => member.nodeId));
    removedMemberIds.value = new Set([...removedMemberIds.value].filter(id => retained.has(id)));
    // A previously unused card may have acquired a real member address.
    // Keep local endpoints and explicit removals, refresh other candidates.
    const layout = context.domains.find(item => item.id === latest.id)?.layout ?? latest.layout;
    const known = new Map(draft.value.members.map(member => [member.nodeId, member]));
    for (const member of canvasMembers(nodes.value, latest.members)) {
      const existing = known.get(member.nodeId);
      if (existing) {
        if (!previousMembers.has(member.nodeId) && !removedMemberIds.value.has(member.nodeId)) existing.address = member.address;
        continue;
      }
      draft.value.members.push(clone(member));
      const position = layout[member.nodeId];
      if (position) draft.value.layout[member.nodeId] = clone(position);
    }
  } else if (selectedDomainId.value || draft.value.id) {
    selectedDomainId.value = null;
    draft.value.id = "";
    removedMemberIds.value.clear();
    removedConnections.clear();
    // A deleted session cannot restore masked credentials from the server.
    for (const session of Object.values(sessionDrafts.value)) {
      if (session.bgp.password === SECRET_PLACEHOLDER) session.bgp.password = "";
      if (session.bgp.aoKeys === SECRET_PLACEHOLDER) session.bgp.aoKeys = "";
    }
  }
  if (!useLatest && !conflict.value) {
    draftDirty.value = !latest || review.formKey.value !== cleanForm;
    void openReview();
  }
}

async function openReview(): Promise<void> {
  if (!props.active || !draft.value || loading.value || saving.value || conflict.value || layoutSaving.value) return;
  for (const [side, editor] of [["left", leftEditor.value], ["right", rightEditor.value]] as const) {
    const problem = editor?.firstProblem();
    if (!problem) continue;
    review.invalidate();
    error.value = problem.message;
    dispatchToast(problem.message, "error");
    if (endpointView.value !== "both") await focusPairSide(side);
    await problem.reveal();
    return;
  }
  error.value = "";
  await nextTick();
  if (!props.active || loading.value || saving.value || conflict.value) return;
  reviewDialog.value?.open();
  await review.run();
}

function closeReview(): void {
  review.cancel();
  reviewDialog.value?.close();
}

function acceptSavedDomains(response: IbgpDomainListResponse, selectedId?: string): void {
  domainState.adopt(response);
  draftDirty.value = false;
  saving.value = false;
  const target = selectedId ?? response.domains[0]?.id;
  if (target) selectDomain(target, true);
  else newDomain();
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
  const key = pairKey(source, target);
  const undo = removedConnections.get(key);
  const id = undo?.id ?? makeClientAdjacencyId();
  removedConnections.delete(key);
  removedMemberIds.value.delete(source);
  removedMemberIds.value.delete(target);
  const adjacency: IbgpAdjacency = undo ?? {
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
  endpointView.value = adjacency.rightNodeId === source ? "right" : "left";
  revealPair();
}

function removeConnection(adjacency: IbgpAdjacency): void {
  if (!draft.value) return;
  connection.clear();
  draft.value.adjacencies = draft.value.adjacencies.filter(
    (item) => item.id !== adjacency.id,
  );
  removedConnections.set(pairKey(adjacency.leftNodeId, adjacency.rightNodeId), adjacency);
  if (selectedAdjacencyId.value === adjacency.id)
    selectedAdjacencyId.value = draft.value.adjacencies[0]?.id ?? null;
}

function updateSessionDraft(sessionId: string, session: BgpSession): void {
  if (!draft.value) return;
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

function beforeUnload(event: BeforeUnloadEvent): void {
  if (draftDirty.value || saving.value) { event.preventDefault(); event.returnValue = ""; }
}
function confirmLeave(logout = false): boolean {
  return !saving.value && (!draftDirty.value || window.confirm(logout
    ? "退出登录会丢弃尚未应用的 iBGP 修改，是否继续？"
    : "当前 iBGP 域有未应用修改，是否离开？草稿会保留在当前页面中。"));
}
defineExpose({ confirmLeave });

watch([() => props.focusTarget, () => props.active, loading], ([target, active, reading]) => {
  if (!active || !target || reading) return;
  emit("focused");
  if (saving.value || choosing.value || layoutSaving.value) {
    error.value = "请先结束当前操作，再定位告警连接。";
    return;
  }
  const domain = domains.value.find(item => item.id === target.domainId);
  const edge = domain?.adjacencies.find(item => item.id === target.adjacencyId);
  const side = edge?.leftNodeId === target.nodeId ? "left" : "right";
  if (!domain || !edge || (side === "left" ? edge.leftSessionId !== target.sessionId
    : edge.rightNodeId !== target.nodeId || edge.rightSessionId !== target.sessionId)) {
    error.value = "当前版本找不到原告警端，请刷新后重新定位。";
    return;
  }
  if (draftDirty.value && selectedDomainId.value !== domain.id) {
    error.value = "已保留当前域草稿，请先处理未应用修改再切换到告警域。";
    return;
  }
  selectDomain(domain.id);
  if (!draft.value?.adjacencies.some(item => item.id === edge.id && item.leftSessionId === edge.leftSessionId
    && item.rightSessionId === edge.rightSessionId)) {
    error.value = "原连接在当前草稿中已变化，请核对草稿。";
    return;
  }
  selectEdge(edge.id);
  selectNode(target.nodeId);
  const location = target.location;
  void focusPairSide(side).then(() => {
    if (location?.family) void (side === "left" ? leftEditor.value : rightEditor.value)?.jumpToField(location.family, location.direction);
  });
}, { immediate: true, flush: "post" });

watch([selectedAdjacencyId, selectedNodeId], () => { endpointView.value = selectedAdjacency.value?.rightNodeId === selectedNodeId.value ? "right" : "left"; });
watch(review.formKey, key => { draftDirty.value = key !== cleanForm; });

onMounted(() => window.addEventListener("beforeunload", beforeUnload));
onBeforeUnmount(() => window.removeEventListener("beforeunload", beforeUnload));
</script>

<template>
  <section ref="workspace" class="ibgp-workspace" aria-labelledby="ibgpTitle">
    <div class="section-heading ibgp-heading">
      <div>
        <h2 id="ibgpTitle">iBGP 管理</h2>
        <p v-if="draft" class="section-note">在域内建立连接，分别设置两端会话和路由策略。</p>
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
          :disabled="saving || layoutSaving || conflict"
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
      <button class="secondary-button" type="button" :disabled="comparing" @click="compareLatest">{{ comparing ? "正在读取最新版本…" : "加载最新版本并对比" }}</button>
      <p v-if="comparisonError" class="form-error" role="alert">{{ comparisonError }}</p>
      <IbgpConflictComparison v-if="latestContext && configured" :pending="comparing" :local="configured"
        :latest="comparedDomain" :sessions="sessionDrafts" :saved="latestContext.inventory.sessions" @rebase="rebaseDraft" />
    </section>
    <IbgpReviewDialog ref="reviewDialog" :reviewed="reviewed" :removals="pendingRemovals" :pending="previewPending" :error="previewError"
      :inventory="currentInventory" :changed="draftDirty || !selectedDomainId"
      :saving="saving" :conflict="conflict" @close="closeReview" @apply="applyReviewedDomain" />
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
            ><input id="ibgpName" v-model.trim="draft.name" maxlength="80" />
          </div>
          <div class="field">
            <label for="ibgpAsn">内部 ASN</label
            ><input
              id="ibgpAsn"
              v-model.number="draft.asn"
              type="number"
              min="1"
              max="4294967295"

            />
          </div>
        </div>
        <div class="ibgp-connection-panel" :class="{ choosing }" tabindex="-1">
          <div class="panel-head">
            <div>
              <h3><UiIcon name="network" :size="18" />iBGP 拓扑</h3>
              <small>{{ canvasNodes.length }} 个可用节点 · {{ draft.adjacencies.length }} 条连接</small>
            </div>
            <div class="ibgp-map-actions">
              <button v-if="selectedDomainId" class="secondary-button" type="button" :disabled="layoutSaving" @click="saveLayout()">
                <UiIcon name="grid" :size="15" />{{ layoutSaving ? "保存中" : "保存位置" }}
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
            <span v-else-if="!selectedAdjacency">点击添加连接，在拓扑中依次选择端点 A 和端点 B。</span>
            <template v-else>
              <span class="ibgp-desktop-hint">从加号拖出连线，点击已有连线编辑两端会话。</span>
              <span class="ibgp-touch-hint">点加号再选另一端，或直接从加号拖出连线。</span>
            </template>
          </div>
        </div>
        <div ref="canvas" class="ibgp-canvas topology-surface" :style="gridStyle" :class="{ 'choosing-endpoint': choosing, zoomed: scale > 1 }" v-on="viewportEvents"
          tabindex="0" role="group" aria-label="iBGP 拓扑画布" aria-describedby="ibgp-canvas-help"
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home 0 - =">
          <span id="ibgp-canvas-help" class="topology-key-help">方向键平移，按住 Shift 加快。加减键缩放，0 或 Home 显示全部节点，Tab 选择节点与操作。</span>
          <div class="topology-world" :class="{ 'map-overview': overview }" :style="worldStyle">
            <svg class="ibgp-edges topology-edges" aria-hidden="true">
              <g v-for="edge in draft.adjacencies" :key="edge.id" data-edge
                :class="{ chosen: edge.id === selectedAdjacency?.id, disabled: !edge.enabled,
                  warning: edge.id === selectedAdjacency?.id && pairWarning }"
                @click.stop="selectEdge(edge.id)">
                <line class="topology-wire" v-bind="edgeCoordinates(edge)" />
                <line v-if="edge.id === selectedAdjacency?.id && edge.enabled && pairEstablished"
                  class="wire-trace" v-bind="edgeCoordinates(edge)" />
                <line class="edge-hit" v-bind="edgeCoordinates(edge)" />
              </g>
            </svg>
            <button v-for="node in canvasNodes" :key="node.id"
              class="ibgp-node topology-router" :data-topology-node="node.id"
              :aria-pressed="choosing ? firstNode === node.id : editing(node.id)"
              :title="node.name + ' · ' + (node.address || '待设置 IGP 地址') + (choosing ? ' · 选择端点' : ' · 点击查看，拖动移位')"
              :class="{
                selected: editing(node.id),
                nearby: inPair(node.id),
                dragging: dragging?.nodeId === node.id && dragging.position,
                candidate: !memberIds.has(node.id),
                'ibgp-candidate': !memberIds.has(node.id),
                'connect-source': choosing && firstNode === node.id,
                'connect-target': choosing && firstNode !== node.id,
              }"
              type="button"
              :style="{ left: layoutForId(node.id).x + 'px', top: layoutForId(node.id).y + 'px' }"
              @focus="inspectedNodeId = node.id"
              @pointerdown.stop="startDrag($event, node.id)" @pointermove.stop="dragNode"
              @pointerup.stop="stopDrag" @pointercancel.stop="stopDrag" @lostpointercapture.stop="stopDrag"
              @click="shouldSelect($event, node.id) && selectNode(node.id)">
              <span v-if="firstNode === node.id" class="router-endpoint ibgp-node-endpoint-badge ibgp-node-endpoint-a">A</span>
              <span v-else-if="secondNode === node.id" class="router-endpoint ibgp-node-endpoint-badge ibgp-node-endpoint-b">B</span>
              <RouterGlyph />
              <span v-if="inPair(node.id) && liveAdjacency" class="router-status"
                :class="endpointRows.find(row => row.node?.id === node.id)?.state.tone" />
              <strong>{{ node.name }}</strong>
              <small>{{ node.address || "待设置 IGP 地址" }}</small>
              <span class="router-note">{{ memberIds.has(node.id) ? node.connectionCount + ' 条连接' : removedMemberIds.has(node.id) ? '待移除' : '未加入' }}</span>
            </button>
            <TopologyConnector :nodes="canvasNodes" :position="position" :offset="72" :half-height="34" :from="choosing ? firstNode : null"
              :disabled="!active || saving || !!dragging" @choose="connection.port" @connect="connection.connect" />
          </div>
          <TopologyControls :minimum="minimumScale" protocol="ibgp" :scale="scale" :nodes="canvasNodes" :choosing="choosing" :first="firstNode" :links="linkChoices"
            @zoom="zoom" @center="center" @locate="locateNode" @edit="selectEdge" />
        </div>
        <div v-if="inspectedNode" class="ibgp-node-detail" aria-live="polite">
          <UiIcon name="server" :size="15" />
          <strong>{{ inspectedNode.name }}</strong>
          <span>{{ memberIds.has(inspectedNode.id) ? '域成员' : removedMemberIds.has(inspectedNode.id) ? '待移除' : '未加入' }}</span>
          <code>{{ inspectedNode.address || '待设置 IGP 地址' }}</code>
        </div>
        <IbgpIsolatedMembers :members="isolated" :nodes="nodes" :removed="removedMemberIds"
          :domain="appliedDomain?.name ?? draft.name" @toggle="toggleRemoval" />
      </section>

      <section v-if="selectedAdjacency" class="ibgp-pair-workspace" tabindex="-1" aria-label="双端会话配置">
        <button class="secondary-button ibgp-mobile-back" type="button" @click="canvas?.scrollIntoView({ block: 'center', behavior: scrollBehavior() })">
          <UiIcon name="back" :size="16" />返回拓扑
        </button>
        <div class="subsection-head ibgp-pair-heading">
          <div class="pair-title">
            <h3>双端会话配置</h3>
            <label class="compact-toggle"><span>启用当前连接</span><input v-model="selectedAdjacency.enabled" type="checkbox" /><i aria-hidden="true" /></label>
            <button class="text-danger-button" type="button" @click="removeConnection(selectedAdjacency)">移除连接</button>
          </div>
          <div class="ibgp-pair-status">
            <span class="ibgp-live-title">{{ liveAdjacency ? "已应用会话" : "新连接" }}</span>
            <span v-for="row in endpointRows" :key="row.side" :class="['ibgp-status', row.state.tone]">
              <strong>{{ row.node?.name }}</strong>
              <span :key="row.state.label"><i />{{ row.state.label }}</span>
              <!-- Generated names often differ only in the endpoint suffix. -->
              <code v-if="row.protocol" :title="row.protocol"><span>{{ row.protocol.slice(0, -8) }}</span>{{ row.protocol.slice(-8) }}</code>
            </span>
            <button class="secondary-button compact-button" type="button" :disabled="endpointsPending || !liveAdjacency?.enabled" @click="refreshEndpoints">
              <UiIcon name="refresh" :size="14" />{{ endpointsPending ? "正在读取" : "刷新双端状态" }}
            </button>
          </div>
          <div v-if="draftDirty || !liveAdjacency" class="ibgp-runtime-draft" role="status">
            <strong>草稿尚未应用</strong>
            <span v-if="liveAdjacency && selectedAdjacency.enabled !== liveAdjacency.enabled">{{ selectedAdjacency.enabled ? "将启用连接" : "将停用连接" }}</span>
            <template v-for="row in endpointRows" :key="row.side">
              <span v-if="row.changes">{{ row.node?.name }} · {{ row.changes }}</span>
            </template>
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
        <IbgpPairSummary v-if="leftSession && rightSession && leftNode && rightNode && currentInventory"
          ref="pairSummary" :key="selectedAdjacency.id" :left="leftSession" :right="rightSession"
          :left-name="leftNode.name" :right-name="rightNode.name" :inventory="currentInventory" @jump="inspectPairField" />
        <div v-if="leftNode && rightNode" class="pair-return">
          <strong>{{ endpointView === "both" ? leftNode.name + " ↔ " + rightNode.name : editingNodeId === rightNode.id ? rightNode.name : leftNode.name }}</strong>
          <button class="secondary-button compact-button" type="button" @click="pairSummary?.restore()">返回双端摘要</button>
        </div>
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
