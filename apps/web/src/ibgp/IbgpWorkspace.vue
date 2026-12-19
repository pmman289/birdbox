<script setup lang="ts">
import { SECRET_PLACEHOLDER } from "@birdbox/contracts/credential-fields";
import { useWorkspaceRuntime } from "../shared/use-workspace-runtime";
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
  ChannelPolicy,
  IbgpAdjacency,
  IbgpDomain,
  Inventory,
  ManagedNode,
  Peer,
  PolicyFunction,
} from "@birdbox/contracts/inventory";
import type { NodeRuntime } from "@birdbox/contracts/api";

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
import PolicyActionDialog from "../sessions/PolicyActionDialog.vue";
import { defaultBgpOptions, defaultChannel } from "../sessions/session-draft";
import IbgpSessionSideEditor from "./IbgpSessionSideEditor.vue";

const { dashboard } = useDashboardStore();
const domains = ref<IbgpDomain[]>([]);
const selectedDomainId = ref<string | null>(null);
const selectedNodeId = ref<string | null>(null);
const selectedAdjacencyId = ref<string | null>(null);
const endpointView = ref<"left" | "right" | "both">("left");
const workspace = ref<HTMLElement | null>(null);
const reviewDialog = ref<HTMLDialogElement | null>(null);
const draft = ref<IbgpDomain | null>(null);
const sessionDrafts = ref<Record<string, BgpSession>>({});
const loading = ref(false);
const saving = ref(false);
const layoutSaving = ref(false);
const error = ref("");
const connectionSelectionStep = ref<"idle" | "a" | "b" | "config">("idle");
const connectionSelectionFirstNodeId = ref<string | null>(null);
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
const runtimeByNodeId = ref<Record<string, NodeRuntime>>({});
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
const selectedAdjacency = computed(
  () =>
    draft.value?.adjacencies.find(
      (item) => item.id === selectedAdjacencyId.value,
    ) ?? null,
);
// The workspace stays mounted between tabs. Only a clean draft may take a
// fresh snapshot automatically. Dirty editors retain the revision they read.
watch(() => props.active, (active, _, onCleanup) => {
  if (!active || draftDirty.value || saving.value || layoutSaving.value) return;
  const controller = new AbortController();
  onCleanup(() => {
    controller.abort();
    loading.value = false;
  });
  void loadDomains(controller.signal);
}, { immediate: true });

useWorkspaceRuntime(
  () => props.active && !loading.value && !!selectedAdjacency.value,
  10_000,
  readIbgpRuntimes,
  () => selectedAdjacency.value,
);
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
const connectionSelectionFromNode = computed(() =>
  nodes.value.find((node) => node.id === connectionSelectionFirstNodeId.value) ?? null,
);
const connectionSelectionToNode = computed(() => {
  const adjacency = selectedAdjacency.value;
  const firstNodeId = connectionSelectionFirstNodeId.value;
  if (!adjacency || !firstNodeId) return null;
  const remoteNodeId = adjacency.leftNodeId === firstNodeId ? adjacency.rightNodeId : adjacency.leftNodeId;
  return nodes.value.find((node) => node.id === remoteNodeId) ?? null;
});
const connectionSelectionStepLabel = computed(() => {
  if (connectionSelectionStep.value === "a") return "第 1 步 · 选择端点 A：点击拓扑中的一个节点。";
  if (connectionSelectionStep.value === "b") return `第 2 步 · 选择端点 B：已选 A“${connectionSelectionFromNode.value?.name ?? "当前节点"}”，点击另一个节点完成配对。`;
  if (connectionSelectionStep.value === "config") return "第 3 步 · 配置双端：连接已建立，分别编辑两端会话参数。";
  return "点击“添加连接”，再按拓扑中的 A → B 顺序选择两端。";
});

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

function protocolRuntime(session: BgpSession | null): NodeRuntime["protocols"][number] | null {
  if (!session) return null;
  return runtimeByNodeId.value[session.nodeId]?.protocols.find(
    (protocol) => protocol.name === session.protocolName,
  ) ?? null;
}

function sessionStatus(session: BgpSession | null): string {
  if (session && !session.enabled) return "已停用";
  const protocol = protocolRuntime(session);
  if (!protocol) return "未获取";
  if (protocol.established) return "已建立";
  if (protocol.state) return protocol.state;
  return protocol.configured ? "未连接" : "未配置";
}

function sessionStatusClass(session: BgpSession | null): string {
  const protocol = protocolRuntime(session);
  if (protocol?.established) return "status-established";
  if (protocol?.state?.toLowerCase() === "idle" || protocol?.state?.toLowerCase() === "active") return "status-warning";
  return "status-unknown";
}

async function readIbgpRuntimes(signal: AbortSignal): Promise<void> {
  const pair = selectedAdjacency.value;
  if (!pair) return;
  const nodeIds = [pair.leftNodeId, pair.rightNodeId];
  const results = await Promise.allSettled(
    nodeIds.map((nodeId) => api<{ runtime: NodeRuntime }>(`/api/nodes/${encodeURIComponent(nodeId)}/runtime`, { signal })),
  );
  const next: Record<string, NodeRuntime> = {};
  results.forEach((result, index) => {
    if (result.status === "fulfilled" && result.value.runtime) {
      const nodeId = nodeIds[index];
      if (nodeId) next[nodeId] = result.value.runtime;
    }
  });
  if (signal.aborted || selectedAdjacency.value !== pair) return;
  runtimeByNodeId.value = next;
}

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
  if (window.matchMedia("(max-width: 1099px)").matches) panel?.scrollIntoView({ block: "start" });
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
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
  target?.focus({ preventScroll: true });
}

function clone<T>(value: T): T {
  return cloneReactive(value);
}

const { canvasNodes, layoutForId, startDrag, dragNode, stopDrag, shouldSelect } = useIbgpCanvas(
  useTemplateRef<HTMLElement>("canvas"), draft, nodes,
  () => !props.active || saving.value || layoutSaving.value,
  nodeId => void saveLayout(nodeId),
);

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
  runtimeByNodeId.value = {};
  selectedDomainId.value = domainId;
  draft.value = clone(domain);
  draft.value.members = canvasMembers(nodes.value, storedDomain(domain.id)?.members ?? domain.members);
  selectedNodeId.value = draft.value.members[0]?.nodeId ?? null;
  selectedAdjacencyId.value = domain.adjacencies[0]?.id ?? null;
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
  connectionSelectionStep.value = "idle";
  connectionSelectionFirstNodeId.value = null;
}

function newDomain(): void {
  if (!confirmDiscardDraft()) return;
  resetReview();
  runtimeByNodeId.value = {};
  selectedDomainId.value = null;
  draft.value = makeDraft();
  selectedNodeId.value = draft.value.members[0]?.nodeId ?? null;
  selectedAdjacencyId.value = null;
  suppressDraftDirty = true;
  sessionDrafts.value = {};
  suppressDraftDirty = false;
  connectionSelectionStep.value = "idle";
  connectionSelectionFirstNodeId.value = null;
  previewSides.value = [];
  previewValid.value = null;
  draftDirty.value = false;
  runtimeByNodeId.value = {};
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

function selectNode(nodeId: string): void {
  if (connectionSelectionStep.value === "a") {
    connectionSelectionFirstNodeId.value = nodeId;
    selectedNodeId.value = nodeId;
    selectedAdjacencyId.value = null;
    connectionSelectionStep.value = "b";
    return;
  }
  if (connectionSelectionStep.value === "b") {
    const firstNodeId = connectionSelectionFirstNodeId.value;
    if (!firstNodeId) {
      connectionSelectionStep.value = "a";
      return;
    }
    if (firstNodeId === nodeId) return;
    selectedNodeId.value = firstNodeId;
    connectNode(nodeId);
    connectionSelectionStep.value = "config";
    // A new adjacency is a two-sided editing task. Show both endpoint
    // editors immediately instead of making the user discover the toggle.
    endpointView.value = "both";
    return;
  }
  selectedNodeId.value = nodeId;
  const adjacency = draft.value?.adjacencies.find(
    (item) => item.leftNodeId === nodeId || item.rightNodeId === nodeId,
  );
  selectedAdjacencyId.value = adjacency?.id ?? null;
}

function startConnectionSelection(): void {
  if (!draft.value || draft.value.members.length < 2) return;
  connectionSelectionStep.value = "a";
  connectionSelectionFirstNodeId.value = null;
  selectedAdjacencyId.value = null;
}

function selectConnectionSelectionStep(step: "a" | "b" | "config"): void {
  if (step === "a") {
    startConnectionSelection();
    return;
  }
  if (connectionSelectionFirstNodeId.value) connectionSelectionStep.value = "b";
  if (step === "config" && selectedAdjacency.value) connectionSelectionStep.value = "config";
}

function connectionTo(nodeId: string): IbgpAdjacency | null {
  if (!draft.value || !selectedNodeId.value) return null;
  return (
    draft.value.adjacencies.find(
      (item) =>
        (item.leftNodeId === selectedNodeId.value &&
          item.rightNodeId === nodeId) ||
        (item.leftNodeId === nodeId &&
          item.rightNodeId === selectedNodeId.value),
    ) ?? null
  );
}

function makeClientAdjacencyId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const fallback = `${Date.now().toString(36)}_${(adjacencySequence += 1).toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `ibgp_adj_${(uuid ?? fallback).replaceAll("-", "").slice(0, 24)}`;
}

function connectNode(nodeId: string): void {
  if (!draft.value || !selectedNodeId.value || selectedNodeId.value === nodeId)
    return;
  const existing = connectionTo(nodeId);
  if (existing) {
    selectedAdjacencyId.value = existing.id;
    return;
  }
  const id = makeClientAdjacencyId();
  markDraftDirty();
  const adjacency: IbgpAdjacency = {
    id,
    leftNodeId: selectedNodeId.value,
    rightNodeId: nodeId,
    enabled: true,
    leftSessionId: `${id}_left`,
    rightSessionId: `${id}_right`,
  };
  draft.value.adjacencies.push(adjacency);
  ensureAdjacencySessions(adjacency);
  selectedAdjacencyId.value = adjacency.id;
}

function removeConnection(adjacency: IbgpAdjacency): void {
  if (!draft.value) return;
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

function insertPolicyFunction(resource: PolicyFunction): void {
  const context = policyActionContext.value;
  const session = context ? sessionDrafts.value[context.sessionId] : null;
  if (!session || !context) return;
  const { family, direction } = context;
  const channel = session.channels[family];
  const policyKey = direction === "import" ? "importPolicy" : "exportPolicy";
  const policy: ChannelPolicy = channel[policyKey];
  if (
    policy.steps.some(
      (step) => step.type === "function" && step.functionId === resource.id,
    )
  )
    return;
  const steps = [...policy.steps];
  const formIndex = steps.findIndex((step) => step.type === "form");
  steps.splice(formIndex < 0 ? steps.length : formIndex, 0, {
    type: "function",
    functionId: resource.id,
    action: "execute",
  });
  if (!steps.some((step) => step.type === "form")) steps.push({ type: "form" });
  channel[policyKey] = { ...policy, mode: "combined", steps, filterId: null, inlineFilterSource: null };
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
watch(selectedAdjacency, () => { runtimeByNodeId.value = {}; });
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
    <div class="section-heading">
      <div>
        <p class="eyebrow">INTERNAL BGP</p>
        <h2 id="ibgpTitle">iBGP 管理</h2>
        <p class="section-note">
          域内节点默认不建立连接；点击“添加连接”，再在拓扑中选择端点 A 和端点 B。
        </p>
      </div>
      <div class="ibgp-toolbar" :inert="loading">
        <select
          :disabled="saving"
          :value="selectedDomainId ?? ''"
          aria-label="选择 iBGP 域"
          @change="handleDomainSelect"
        >
          <option :value="null">选择域</option>
          <option v-for="domain in domains" :key="domain.id" :value="domain.id">
            {{ domain.name }} · AS{{ domain.asn }}
          </option>
        </select>
        <button class="secondary-button" type="button" :disabled="saving" @click="newDomain">
          新建域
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
      </div>
    </div>
    <ProtocolWorkflow v-if="draft" label="iBGP 配置步骤" :steps="workflowSteps" :disabled="saving" @select="focusWorkflowStep" />
    <div v-if="draft" class="protocol-context-strip" role="status">
      <strong>{{ draft.name || '未命名域' }}</strong>
      <span>{{ draftDirty ? '有未保存修改' : selectedDomainId ? '已保存' : '新域 · 尚未应用' }}</span>
      <span>{{ configuredMemberCount }} 个域成员 · 仅下发配置有变化的节点</span>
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
    <dialog ref="reviewDialog" class="editor-dialog ibgp-review-dialog" aria-labelledby="ibgpReviewTitle" @cancel.prevent="closeReview">
      <div class="dialog-head"><span class="dialog-icon">✓</span><div><p class="eyebrow">iBGP 保存预检</p><h2 id="ibgpReviewTitle">保存前预检</h2></div></div>
      <p class="dialog-note">仅检查并下发完整生成配置实际发生变化的节点；未变化节点不会连接、预检或应用。</p>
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
            <pre>{{ item.diff }}</pre>
          </details>
        </div>
      </template>
      <div class="dialog-actions">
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
    <div v-if="loading" class="empty-state">正在加载 iBGP 域…</div>
    <div v-else-if="!draft" class="empty-state">
      <strong>还没有 iBGP 域</strong
      ><button class="secondary-button" type="button" @click="newDomain">
        创建第一个域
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
        <div class="panel-head">
          <div>
            <h3>iBGP 拓扑</h3>
            <small
              >{{ canvasNodes.length }} 个可选节点 ·
              {{ draft.adjacencies.length }} 条双向连接</small
            >
          </div>
          <button
            class="secondary-button compact-button"
            type="button"
            :disabled="layoutSaving || !selectedDomainId"
            @click="saveLayout()"
          >
            {{ layoutSaving ? "保存中" : "保存位置" }}
          </button>
        </div>
        <div
          ref="canvas"
          class="ibgp-canvas"
          @pointermove="dragNode"
          @pointerup="stopDrag"
          @pointercancel="stopDrag"
          @lostpointercapture="stopDrag"
        >
          <svg class="ibgp-edges" aria-hidden="true">
            <line
              v-for="edge in draft.adjacencies"
              :key="edge.id"
              :class="{ selected: selectedAdjacencyId === edge.id }"
              :x1="layoutForId(edge.leftNodeId).x + 72"
              :y1="layoutForId(edge.leftNodeId).y + 34"
              :x2="layoutForId(edge.rightNodeId).x + 72"
              :y2="layoutForId(edge.rightNodeId).y + 34"
            />
          </svg>
          <button
            v-for="node in canvasNodes"
            :key="node.id"
            class="ibgp-node"
            :class="{
              selected: selectedNodeId === node.id,
              'connect-source': connectionSelectionStep === 'b' && connectionSelectionFirstNodeId === node.id,
              'connect-target': connectionSelectionStep === 'a' || (connectionSelectionStep === 'b' && connectionSelectionFirstNodeId !== node.id),
            }"
            type="button"
            :style="{
              left: `${layoutForId(node.id).x}px`,
              top: `${layoutForId(node.id).y}px`,
            }"
            @pointerdown="startDrag($event, node.id)"
            @click="shouldSelect($event, node.id) && selectNode(node.id)"
          >
            <span v-if="connectionSelectionStep === 'b' && connectionSelectionFirstNodeId === node.id" class="ibgp-node-endpoint-badge ibgp-node-endpoint-a">A</span>
            <span v-else-if="connectionSelectionStep === 'config' && selectedAdjacency && (selectedAdjacency.leftNodeId === node.id || selectedAdjacency.rightNodeId === node.id)" class="ibgp-node-endpoint-badge ibgp-node-endpoint-b">{{ connectionSelectionFirstNodeId === node.id ? 'A' : 'B' }}</span>
            <strong>{{ node.name }}</strong>
            <span>{{ node.connectionCount }} 条连接</span>
            <small>{{ node.address || "待设置 IGP 地址" }}</small>
          </button>
        </div>
      </section>

      <section class="ibgp-connection-panel" tabindex="-1">
        <div class="ibgp-connection-controls">
          <div class="subsection-head">
            <div>
              <h3>拓扑连接</h3>
              <span v-if="connectionSelectionStep !== 'idle'" role="status" aria-live="polite">{{ connectionSelectionStepLabel }}</span>
              <span v-else>点击“添加连接”，在拓扑中依次选择端点 A 和端点 B</span>
            </div>
            <button class="primary-button compact-button" type="button" :disabled="draft.members.length < 2" @click="startConnectionSelection">添加连接</button>
          </div>
          <div v-if="connectionSelectionStep !== 'idle'" class="ibgp-connection-selection-flow" aria-label="添加 iBGP 连接步骤">
            <button type="button" class="ibgp-connection-selection-step" :class="{ active: connectionSelectionStep === 'a', done: !!connectionSelectionFromNode }" @click="selectConnectionSelectionStep('a')"><span>1</span><strong>选择端点 A</strong><small>拓扑节点</small></button>
            <button type="button" class="ibgp-connection-selection-step" :class="{ active: connectionSelectionStep === 'b' }" :disabled="!connectionSelectionFromNode" @click="selectConnectionSelectionStep('b')"><span>2</span><strong>选择端点 B</strong><small>拓扑节点</small></button>
            <button type="button" class="ibgp-connection-selection-step" :class="{ active: connectionSelectionStep === 'config' }" :disabled="!selectedAdjacency" @click="selectConnectionSelectionStep('config')"><span>3</span><strong>配置双端</strong><small>分别编辑会话</small></button>
            <p class="ibgp-connection-selection-hint">{{ connectionSelectionStepLabel }}</p>
          </div>
          <div v-if="connectionSelectionStep !== 'idle'" class="ibgp-connection-selection-summary" aria-label="当前连接端点">
            <button type="button" class="ibgp-connection-endpoint-card" :class="{ active: connectionSelectionStep === 'a', ready: !!connectionSelectionFromNode }" @click="selectConnectionSelectionStep('a')"><small>端点 A</small><strong>{{ connectionSelectionFromNode?.name ?? '待选择' }}</strong></button>
            <span aria-hidden="true">↔</span>
            <button type="button" class="ibgp-connection-endpoint-card" :class="{ active: connectionSelectionStep === 'b' }" :disabled="!connectionSelectionFromNode" @click="selectConnectionSelectionStep('b')"><small>端点 B</small><strong>{{ connectionSelectionToNode?.name ?? (connectionSelectionStep === 'b' ? '点击拓扑节点' : '待选择') }}</strong></button>
          </div>
        </div>
      </section>

      <section v-if="selectedAdjacency" class="ibgp-pair-workspace">
        <div class="subsection-head ibgp-pair-heading">
          <div>
            <h3>双端会话配置</h3>
            <span>{{ leftNode?.name }} ↔ {{ rightNode?.name }}</span>
          </div>
          <div v-if="selectedAdjacency" class="ibgp-pair-status">
            <span :class="['ibgp-status', sessionStatusClass(leftSession)]"><i />{{ leftNode?.name }}：{{ sessionStatus(leftSession) }}</span>
            <span :class="['ibgp-status', sessionStatusClass(rightSession)]"><i />{{ rightNode?.name }}：{{ sessionStatus(rightSession) }}</span>
          </div>
          <label class="compact-toggle"><span>启用当前连接</span><input v-model="selectedAdjacency.enabled" type="checkbox" @change="markDraftDirty" /><i aria-hidden="true" /></label>
          <button class="secondary-button compact-button text-danger-button" type="button" @click="removeConnection(selectedAdjacency)">移除连接</button>
          <div class="ibgp-pair-jump" role="group" aria-label="选择编辑端点">
            <button class="secondary-button compact-button" type="button" :aria-pressed="endpointView === 'left'" @click="focusPairSide('left')">编辑 {{ leftNode?.name }}</button>
            <button class="secondary-button compact-button" type="button" :aria-pressed="endpointView === 'right'" @click="focusPairSide('right')">编辑 {{ rightNode?.name }}</button>
            <button class="secondary-button compact-button" type="button" :aria-pressed="endpointView === 'both'" @click="endpointView = 'both'">同时查看双端</button>
          </div>
          <span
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
        <p class="protocol-help">{{ endpointView === 'both' ? '双端对照：每端配置独立保存。' : `当前编辑：${endpointView === 'left' ? leftNode?.name : rightNode?.name}。切换端点保留全部草稿。` }} 导入为从对端接收，导出为向对端发布。</p>
        <div class="ibgp-session-grid" :class="{ 'single-side': endpointView !== 'both' }">
          <div v-if="leftSession && leftPeer && leftNode" v-show="endpointView !== 'right'" ref="leftSideColumn" class="ibgp-side-column">
            <IbgpSessionSideEditor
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
            <IbgpSessionSideEditor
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
    </div>
    <div v-if="draft" class="protocol-action-bar" role="region" aria-label="iBGP 配置操作">
      <span class="protocol-action-state">{{ draftDirty ? '有待应用修改' : '当前配置' }} · {{ previewValid ? '预检通过' : '保存时预检实际变更节点' }} · {{ configuredMemberCount }} 个成员</span>
      <div class="form-actions">
        <button
          class="primary-button"
          type="button"
          :disabled="
            saving || previewPending || !draft || conflict || layoutSaving
          "
          @click="openReview"
        >
          {{ saving ? "正在保存" : draftDirty ? "保存域 · 有未保存修改" : "保存域" }}
        </button>
      </div>
    </div>
  </section>
  <PolicyActionDialog
    ref="policyActionDialog"
    :local-asn="draft?.asn ?? null"
    :node-id="policySession?.nodeId ?? null"
    @saved="insertPolicyFunction"
  />
</template>
