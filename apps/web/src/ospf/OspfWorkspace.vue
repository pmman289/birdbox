<script setup lang="ts">
import FormHeader from "../shared/FormHeader.vue";
import { scrollBehavior } from "../shared/motion";
import UiIcon from "../shared/UiIcon.vue";
import { credentialSafeSummary } from "@birdbox/contracts/credential-fields";
import { runtimeStateClass } from "./runtime-summary";
import { useOspfRuntime } from "./use-ospf-runtime";
import { useLinkInterfaces } from "./use-link-interfaces";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import PolicyEditor from "../sessions/PolicyEditor.vue";
import {
  defaultTopologyPosition, groupParallelLinks, nodePairKey, topologyLines, projectPosition, unprojectPosition,
  TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, type OspfNodePosition,
} from "./topology-geometry";
import { domainLink, domainSelection, editorLink, readDomains, rebaseDomain, type DomainSnapshot, type EditorLink as OspfLink } from "./domain-draft";
import { defaultProtocolOptions, domainSignature, emptyInterfaceOptions } from "./domain-signature";
import { useOspfPreview } from "./use-ospf-preview";
import { useTopologyViewport } from "../topology/use-topology-viewport";
import { useConnectionSelection } from "../topology/use-connection-selection";
import ConnectionBar from "../topology/ConnectionBar.vue";
import TopologyConnector from "../topology/TopologyConnector.vue";
import TopologyControls from "../topology/TopologyControls.vue";
import OspfRoutePathDialog from "./OspfRoutePathDialog.vue";
import type { PathNode } from "./route-path";
import OspfOverview from "./OspfOverview.vue";
import OspfApplyDialog, { type OspfApplyNode } from "./OspfApplyDialog.vue";
import OspfRuntimeDrawer from "./OspfRuntimeDrawer.vue";
import OspfInterfaceField from "./OspfInterfaceField.vue";
import OspfAreaEntries from "./OspfAreaEntries.vue";
import OspfVirtualLinks from "./OspfVirtualLinks.vue";
import OspfPasswordFields from "./OspfPasswordFields.vue";
import type {
  ChannelPolicy,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
  OspfVersion,
  OspfNodeConfig,
  OspfInterfaceOptions,
  OspfProtocolOptions,
  OspfAreaOptions,
  OspfVirtualLink,
  OspfPasswordOptions,
} from "@birdbox/contracts/inventory";
import { resourceAppliesToNode, type NodeScopedResource } from "@birdbox/contracts/resource-scope";
import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";
import { needsReconciliation, reconcileDomain } from "../shared/reconcile-write";
import { dispatchToast } from "../shared/events";
import type { DeploymentReport, OspfDomainListResponse } from "@birdbox/contracts/api";

interface OspfNode extends PathNode {
  v2: string;
  v3: string;
  neighbors: number;
  routes: number;
}

const { dashboard } = useDashboardStore();
const lifetime = new AbortController();
const props = defineProps<{ active: boolean }>();
const selectedNodeId = ref("");
const ospfDomainId = ref<string | null>(null);
const domainSnapshot = shallowRef<DomainSnapshot | null>(null);
const {
  runtimeByNode, runtimeLoadError, selectedRuntime, runtimeAreaCount, neighborDetailsUnavailable,
  routeDetailsUnavailable, resetRuntime, refreshRuntime,
} = useOspfRuntime(
  () => props.active,
  () => ospfDomainId.value && domainSnapshot.value?.activeIds.has(ospfDomainId.value) ? ospfDomainId.value : null,
  selectedNodeId,
);
const runtimeDetailKind = ref<"neighbors" | "routes" | "areas" | null>(null);
const pathStart = ref<string | null>(null);
const previewDialog = ref<HTMLDialogElement | null>(null);
function makeDraftDomainId(): string {
  return `ospf_${Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, "0")).join("")}`;
}
const draftDomainId = ref(makeDraftDomainId());
const ospfActionPending = ref<"preview" | "draft" | "save" | null>(null);
const applyDialogOpen = ref(false);
const applyDialogError = ref("");
const applyCompleted = ref(false);
const applyNodes = ref<OspfApplyNode[]>([]);
const nodes = computed<OspfNode[]>(
  () =>
    dashboard.value?.inventory.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      routerId: node.routerId,
      igpAddress: node.igpAddress,
      v2: runtimeByNode.value[node.id]?.v2 ?? "未检查",
      v3: runtimeByNode.value[node.id]?.v3 ?? "未检查",
      neighbors: runtimeByNode.value[node.id]?.neighbors ?? 0,
      routes: runtimeByNode.value[node.id]?.routes ?? 0,
    })) ?? [],
);
const overviewNodes = computed(() => nodes.value.filter((node) => nodeConfigs.value[node.id]).map((node) => ({
  id: node.id,
  name: node.name,
  v2: nodeConfigs.value[node.id]?.versions.includes("ospfv2") ? node.v2 : "未启用",
  v3: nodeConfigs.value[node.id]?.versions.includes("ospfv3") ? node.v3 : "未启用",
  neighbors: node.neighbors,
  routes: node.routes,
  error: runtimeLoadError.value || runtimeByNode.value[node.id]?.error || null,
})));
const selectedRuntimeError = computed(() => runtimeLoadError.value || selectedRuntime.value.error);
const hasSelectedRuntime = computed(() => !!runtimeByNode.value[selectedNodeId.value] && !selectedRuntimeError.value);
type OspfInspectorTarget =
  | { kind: "domain" }
  | { kind: "node"; nodeId: string }
  | { kind: "link"; linkId: string }
  | { kind: "area"; areaId: string };
const inspectorTarget = ref<OspfInspectorTarget>({ kind: "domain" });
const showNodePanel = computed(() => ["domain", "node"].includes(inspectorTarget.value.kind));
const inspectorElement = ref<HTMLElement | null>(null);
async function revealInspector(): Promise<void> {
  await nextTick();
  const inspector = inspectorElement.value;
  inspector?.querySelector<HTMLElement>(".ospf-inspector-body")?.scrollTo({ top: 0 });
  if (window.matchMedia("(max-width: 760px)").matches) inspector?.scrollIntoView({ block: "start" });
}
const selectedAreaId = ref<string | null>(null);
const enabledVersions = ref<OspfVersion[]>(["ospfv2"]);
const enabled = ref(true);
const routerId = ref("172.20.177.7");
const bfd = ref(false);
const gracefulRestart = ref(false);
const redistributeStatic = ref(false);
const protocolOptions = ref<OspfProtocolOptions>(defaultProtocolOptions());
const areaOptions = ref<Record<string, OspfAreaOptions>>({});
const virtualLinks = ref<OspfVirtualLink[]>([]);
const configuredAreas = computed(() => [...new Set([
  ...selectedNodeLinks.value.map((link) => link.area),
  ...Object.keys(areaOptions.value),
  ...virtualLinks.value.map((link) => link.area),
])].sort());
function ensureAreaOptions(area: string): OspfAreaOptions {
  if (!areaOptions.value[area]) areaOptions.value = { ...areaOptions.value, [area]: {} };
  return areaOptions.value[area]!;
}
function addArea(): void {
  const candidates = Array.from({ length: 254 }, (_, index) => `0.0.${Math.floor(index / 254)}.${index + 1}`);
  const area = candidates.find((candidate) => !configuredAreas.value.includes(candidate)) ?? `10.0.0.${configuredAreas.value.length + 1}`;
  areaOptions.value = { ...areaOptions.value, [area]: {} };
}
function removeArea(area: string): void {
  if (area === "0.0.0.0") return;
  const affectedLinks = links.value.filter((link) => link.area === area);
  const affectedNodes = new Set(affectedLinks.flatMap((link) => [link.from, link.to]));
  const impact = affectedLinks.length
    ? `Area ${area} 关联 ${affectedLinks.length} 条链路和 ${affectedNodes.size} 个节点。确认后将这些链路移到 Backbone Area 0.0.0.0。`
    : `确认删除 Area ${area}？`;
  if (!window.confirm(impact)) return;
  if (affectedLinks.length) links.value = links.value.map((link) => link.area === area ? { ...link, area: "0.0.0.0" } : link);
  const next = { ...areaOptions.value };
  delete next[area];
  areaOptions.value = next;
  virtualLinks.value = virtualLinks.value.filter((link) => link.area !== area);
}
function addVirtualLink(): void {
  // A virtual link must use a non-Backbone transit area. Prefer an area
  // already present in the topology and keep a valid editable placeholder
  // when the domain has not acquired one yet.
  const area = configuredAreas.value.find((item) => item !== "0.0.0.0") ?? "1.1.1.1";
  if (!areaOptions.value["0.0.0.0"]) areaOptions.value = { ...areaOptions.value, "0.0.0.0": {} };
  const used = new Set(virtualLinks.value.map((link) => `${link.id}:${link.area}`));
  const candidates = Array.from({ length: 254 }, (_, index) => `198.51.100.${index + 1}`);
  const id = candidates.find((candidate) => !used.has(`${candidate}:${area}`)) ?? `203.0.113.${virtualLinks.value.length + 1}`;
  virtualLinks.value = [...virtualLinks.value, { id, area, authentication: "none", passwordOptions: {} }];
}
function ensurePasswordOptions(options: OspfInterfaceOptions): OspfPasswordOptions {
  if (!options.passwordOptions) options.passwordOptions = {};
  return options.passwordOptions;
}
function stabilizeDraftForSerialization(): void {
  for (const link of links.value) ensureLinkEndpointOptions(link);
  for (const area of configuredAreas.value) if (!areaOptions.value[area]) areaOptions.value = { ...areaOptions.value, [area]: {} };
  for (const link of virtualLinks.value) if (!link.passwordOptions) link.passwordOptions = {};
}
function areaListText(area: string, key: "networks" | "external" | "stubnets"): string {
  const items = ensureAreaOptions(area)[key] as Array<{ prefix: string }> | undefined;
  return items?.map((item) => item.prefix).join(", ") ?? "";
}
function setAreaListText(area: string, key: "networks" | "external" | "stubnets", value: string): void {
  const prefixes = value.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
  const current = ensureAreaOptions(area);
  const items = prefixes.map((prefix) => ({ prefix }));
  areaOptions.value = { ...areaOptions.value, [area]: { ...current, [key]: items } };
}
function addAreaEntry(area: string, key: "networks" | "external" | "stubnets"): void {
  const current = ensureAreaOptions(area);
  const items = [...((current[key] ?? []) as Array<Record<string, unknown>>), { prefix: "" }];
  areaOptions.value = { ...areaOptions.value, [area]: { ...current, [key]: items } };
}
function removeAreaEntry(area: string, key: "networks" | "external" | "stubnets", index: number): void {
  const current = ensureAreaOptions(area);
  const items = [...((current[key] ?? []) as Array<Record<string, unknown>>)].filter((_, itemIndex) => itemIndex !== index);
  areaOptions.value = { ...areaOptions.value, [area]: { ...current, [key]: items } };
}
function neighborText(link: OspfLink): string {
  const options = link === selectedLink.value ? selectedLinkOptions.value : (link.options ?? {});
  return options.neighbors?.map((item) => `${item.address}${item.eligible ? " eligible" : ""}`).join(", ") ?? "";
}
function setNeighborText(link: OspfLink, value: string): void {
  const options = link === selectedLink.value ? selectedLinkOptions.value : (link.options ?? {});
  options.neighbors = value.split(",").map((item) => item.trim()).filter(Boolean).map((item) => ({ address: item.replace(/\s+eligible$/i, "").trim(), eligible: /\s+eligible$/i.test(item) }));
}
const search = ref("");
const links = ref<OspfLink[]>([]);
const selectedLinkId = ref<string | null>(null);
const addLinkPanel = useTemplateRef<HTMLDialogElement>("addLinkPanel");
const linkDraftLocalInterface = ref("");
const linkDraftRemoteInterface = ref("");
const linkDraftArea = ref("0.0.0.0");
const linkDraftError = ref("");
const connection = useConnectionSelection(() => nodes.value, revealAddLinkConfig);
const {
  step: linkSelectionStep, first: linkSelectionFromId, second: linkSelectionToId,
  from: linkSelectionFromNode, to: linkSelectionToNode, choosing: linkConnectMode,
} = connection;
const showAddLink = computed(() => linkSelectionStep.value !== "idle");
watch(linkSelectionFromId, () => { linkDraftLocalInterface.value = ""; }, { flush: "sync" });
watch(linkSelectionToId, () => { linkDraftRemoteInterface.value = ""; }, { flush: "sync" });
watch(linkSelectionStep, step => {
  if (step !== "config") addLinkPanel.value?.close();
  if (step === "idle") linkDraftArea.value = "0.0.0.0";
  linkDraftError.value = "";
});
const defaultImportPolicy = (): ChannelPolicy => ({
  mode: "combined",
  formAction: "all",
  filterId: null,
  inlineFilterSource: null,
  steps: [{ type: "form" }],
});
const defaultExportPolicy = (): ChannelPolicy => ({
  mode: "combined",
  formAction: "none",
  filterId: null,
  inlineFilterSource: null,
  steps: [{ type: "form" }],
});
const ospfImportPolicies = ref<Record<OspfVersion, ChannelPolicy>>({
  ospfv2: defaultImportPolicy(),
  ospfv3: defaultImportPolicy(),
});
const ospfExportPolicies = ref<Record<OspfVersion, ChannelPolicy>>({
  ospfv2: defaultExportPolicy(),
  ospfv3: defaultExportPolicy(),
});
const ospfExportDefineIds = ref<Record<OspfVersion, string | null>>({
  ospfv2: null,
  ospfv3: null,
});
const policyDefines = ref<PolicyDefine[]>([]);
const policyFunctions = ref<PolicyFunction[]>([]);
const policyFilters = ref<PolicyFilter[]>([]);
const nodeConfigs = ref<Record<string, OspfNodeConfig>>({});
const ospfDomainName = ref("默认 OSPF 域");
const inventoryRevision = ref<number | null>(null);
const ospfDomains = computed(() => domainSnapshot.value?.domains ?? []);
const draftSavedAt = ref<string | null>(null);
const useActiveCredentials = ref(false);
const storedDraft = ref(false);
const conflictError = ref("");
const conflictComparison = shallowRef<(ReturnType<typeof domainSelection> & { snapshot: DomainSnapshot }) | null>(null);
const conflictBase = computed(() => conflictComparison.value && rebaseDomain(conflictComparison.value, storedDraft.value));
let comparisonController: AbortController | null = null;
const conflictPending = ref(false);
function handleOspfError(error: unknown): string {
  const message = error instanceof Error ? error.message : "OSPF 操作失败，草稿已保留";
  if (error instanceof ApiError && (error.code === "STATE_CONFLICT" || error.unknownOutcome || error.committed)) {
    conflictError.value = message;
    invalidatePreview();
  }
  return message;
}
function resetConflict(): void {
  comparisonController?.abort();
  comparisonController = null;
  conflictPending.value = false;
  conflictComparison.value = null;
  conflictError.value = "";
}
async function compareOspfConflict(): Promise<void> {
  comparisonController?.abort();
  const controller = new AbortController();
  comparisonController = controller;
  const id = ospfDomainId.value ?? draftDomainId.value;
  conflictPending.value = true;
  try {
    const snapshot = readDomains(await api<OspfDomainListResponse>("/api/ospf", { signal: controller.signal }));
    if (controller.signal.aborted || id !== (ospfDomainId.value ?? draftDomainId.value)) return;
    conflictComparison.value = { snapshot, ...domainSelection(snapshot, id, true) };
  } catch (error) {
    if (!controller.signal.aborted) conflictError.value = handleOspfError(error);
  } finally {
    if (controller === comparisonController) conflictPending.value = false;
  }
}
async function keepOspfConflictDraft(): Promise<void> {
  const comparison = conflictComparison.value;
  const base = conflictBase.value;
  if (!comparison || !base) return;
  domainSnapshot.value = comparison.snapshot;
  inventoryRevision.value = comparison.revision;
  draftSavedAt.value = comparison.draftSavedAt;
  savedDomainSignature.value = base.baseline ? domainSignature(base.baseline) : "";
  if (ospfDomainId.value && !comparison.domain) draftDomainId.value = ospfDomainId.value;
  ospfDomainId.value = comparison.domain?.id ?? null;
  storedDraft.value = base.stored;
  useActiveCredentials.value = base.useActiveCredentials;
  resetConflict();
  await previewOspf();
}
function adoptOspfRemote(source: "active" | "draft"): void {
  const comparison = conflictComparison.value;
  if (!comparison || !window.confirm("采用服务端最新配置？当前本地修改将被替换。")) return;
  domainSnapshot.value = comparison.snapshot;
  globalNodePosition.value = cloneDraft(comparison.snapshot.layout);
  if (comparison.domain) selectOspfDomain(comparison.domain.id, source === "active");
  else clearOspfDraft();
}
const savedDomainSignature = ref("");
const ospfDomainsState = ref<"loading" | "ready" | "error">("loading");
const ospfLoadError = ref("");
const ospfDomainsReady = computed(() => ospfDomainsState.value === "ready" && !!dashboard.value);
const domainMemberCount = computed(() => Object.keys(nodeConfigs.value).length);

const selectedLink = computed(
  () =>
    topologyLinks.value.find((link) => link.id === selectedLinkId.value) ??
    null,
);
type OspfEndpoint = "from" | "to";
const selectedLinkEndpoint = ref<OspfEndpoint>("from");
const endpointNames = computed(() => {
  const link = selectedLink.value;
  const name = (id: string) => nodes.value.find((node) => node.id === id)?.name ?? id;
  return { from: link ? name(link.from) : "", to: link ? name(link.to) : "" };
});
function cloneInterfaceOptions(value: OspfInterfaceOptions | undefined): OspfInterfaceOptions {
  return JSON.parse(JSON.stringify(value ?? emptyInterfaceOptions())) as OspfInterfaceOptions;
}
function cloneDraft<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function ensureLinkEndpointOptions(link: OspfLink): void {
  const legacy = link.options ?? emptyInterfaceOptions();
  link.localOptions ??= cloneInterfaceOptions(legacy);
  link.remoteOptions ??= cloneInterfaceOptions(legacy);
  link.options ??= link.localOptions;
}
const selectedLinkOptions = computed<OspfInterfaceOptions>(() => {
  const link = selectedLink.value;
  if (!link) return emptyInterfaceOptions();
  ensureLinkEndpointOptions(link);
  return selectedLinkEndpoint.value === "from" ? link.localOptions! : link.remoteOptions!;
});
const nodePosition = ref<Record<string, OspfNodePosition>>({});
const globalNodePosition = ref<Record<string, OspfNodePosition>>({});

const dragging = ref<{ id: string; dx: number; dy: number; start: OspfNodePosition; moved: boolean; pointerId: number; target: HTMLElement } | null>(null);
const suppressNodeClickId = ref<string | null>(null);
const topologyCanvas = useTemplateRef<HTMLElement>("topologyCanvas");
const {
  scale: topologyScale, position: topologyPosition, center: centerTopologyView,
  compact: compactMap, zoom: zoomTopology, pointAt, viewportEvents, worldStyle, focusPoint,
} = useTopologyViewport(topologyCanvas, compact => new Map(Object.entries(nodePosition.value)
  .map(([id, point]) => [id, projectPosition(point, compact)])));
function topologyCanvasPoint(x: number, y: number) {
  const point = pointAt(x, y);
  return point && unprojectPosition(point, compactMap.value);
}
function locateNode(id: string): void {
  if (linkConnectMode.value) connection.choose(id);
  else focusPoint(topologyPosition(id));
}
const layoutSaving = ref(false);
const layoutSaveError = ref("");
let layoutSaveQueue: Promise<void> = Promise.resolve();
watch(() => props.active, active => {
  if (active) return;
  pathStart.value = null;
  connection.clear();
  cancelNodeDrag();
});
let domainRequestGeneration = 0;
let domainAbortController: AbortController | null = null;
const selectedNode = computed(
  () =>
    nodes.value.find((node) => node.id === selectedNodeId.value) ??
    nodes.value[0],
);
const selectedAreaDetails = computed(() => {
  const areas = [...new Set([
    ...selectedNodeLinks.value.map((link) => link.area),
    ...Object.keys(areaOptions.value),
  ])].sort();
  return areas.map((area) => ({
    area,
    links: selectedNodeLinks.value.filter((link) => link.area === area),
    options: areaOptions.value[area] ?? {},
  }));
});
function openRuntimeDetails(kind: "neighbors" | "routes" | "areas"): void {
  runtimeDetailKind.value = kind;
}
function closeRuntimeDetails(): void {
  runtimeDetailKind.value = null;
}
function openOspfPreview(): void {
  previewDialog.value?.showModal();
}
function closeOspfPreview(): void {
  previewDialog.value?.close();
}
const filteredNodes = computed(() =>
  nodes.value.filter((node) =>
    `${node.name} ${node.routerId}`
      .toLowerCase()
      .includes(search.value.toLowerCase()),
  ),
);
function resourceAvailableForSelectedNode(resource: NodeScopedResource): boolean {
  return !selectedNodeId.value || resourceAppliesToNode(resource, selectedNodeId.value);
}
const availableDefines = computed(() =>
  (dashboard.value?.inventory.defines ?? policyDefines.value).filter(resourceAvailableForSelectedNode),
);
const availableFunctions = computed(() =>
  (dashboard.value?.inventory.functions ?? policyFunctions.value).filter(resourceAvailableForSelectedNode),
);
const availableFilters = computed(() =>
  (dashboard.value?.inventory.filters ?? policyFilters.value).filter(resourceAvailableForSelectedNode),
);
function availableDefinesForVersion(version: OspfVersion): PolicyDefine[] {
  const expectedType = version === "ospfv2" ? "cidr4" : "cidr6";
  return availableDefines.value.filter((define) => define.type === expectedType);
}
// NBMA and PtMP can share an interface. Scope choices by endpoint, including used interfaces.
const selectedNodeLinks = computed(() =>
  topologyLinks.value.filter(
    (link) =>
      link.from === selectedNodeId.value || link.to === selectedNodeId.value,
  ),
);
const topologyLinks = computed(() => {
  const nodeIds = new Set(nodes.value.map((node) => node.id));
  return links.value.filter(
    (link) => nodeIds.has(link.from) && nodeIds.has(link.to),
  );
});
const linkChoices = computed(() => {
  const names = new Map(nodes.value.map(node => [node.id, node.name]));
  return topologyLinks.value.map(link => ({
    id: link.id,
    label: `${names.get(link.from)} (${link.localInterface}) ↔ ${names.get(link.to)} (${link.remoteInterface})`,
  }));
});
function editLink(id: string): void {
  const link = topologyLinks.value.find(link => link.id === id);
  if (link) selectLink(link);
}
// Linking enables both endpoints in the draft. There is no separate step
// for adding them to the domain or configuring the default Area.
const setup = computed(() => {
  if (nodes.value.length < 2) return {
    step: 1, title: "还需要受管节点", action: "管理受管节点",
    detail: "在资源管理中添加至少两个节点，即可建立链路。",
  };
  if (!topologyLinks.value.length) return {
    step: 1, title: "从加号拖出第一条链路", action: "选择链路端点",
    detail: "也可以点加号，再点另一个节点。确认两端接口与 Area 后，两个节点会加入草稿。",
  };
  if (!previewValidated.value) return {
    step: 2, title: "检查两端配置", action: "预检并查看变更",
    detail: "点击线路可修改接口、Area 和 Cost。预检会检查各节点的配置，不会下发变更。",
  };
  return {
    step: 3, title: "配置已通过预检", action: "查看变更",
    detail: "核对各节点的变更和应用范围，确认后再下发。",
  };
});
function startNextOspfStep(): void {
  if (nodes.value.length < 2) {
    window.dispatchEvent(new CustomEvent("birdbox:workspace-resource-open", { detail: { target: "nodes" } }));
  } else if (setup.value.step === 1) openAddLink();
  else if (setup.value.step === 2) void previewOspf();
  else openOspfPreview();
}
function ensureNodePositions(nextNodes: OspfNode[] = nodes.value): void {
  const validIds = new Set(nextNodes.map((node) => node.id));
  const next = Object.fromEntries(
    Object.entries(nodePosition.value).filter(([id]) => validIds.has(id)),
  ) as Record<string, OspfNodePosition>;
  // During bootstrap the inventory and OSPF domain load independently. Keep
  // the server layout until node IDs are available, then prune stale entries.
  if (!nextNodes.length) return;
  nextNodes.forEach((node, index) => {
    if (next[node.id]) return;
    next[node.id] = defaultTopologyPosition(index, nextNodes.length);
  });
  nodePosition.value = next;
  centerTopologyView();
}
function resetTopologyLayout(): void {
  if (ospfActionPending.value) return;
  if (!window.confirm("重新排列并保存所有节点的位置？这将覆盖原有布局。若只想看全节点，请使用画布上的适应视图按钮。")) return;
  const next: Record<string, OspfNodePosition> = {};
  nodes.value.forEach((node, index) => {
    next[node.id] = defaultTopologyPosition(index, nodes.value.length);
  });
  nodePosition.value = next;
  centerTopologyView();
  layoutSaveQueue = layoutSaveQueue.then(() => saveLayout(next));
}
watch(() => nodes.value.map((node) => node.id).join(","), () => {
  const nextNodes = nodes.value;
  if (!nextNodes.length) {
    selectedNodeId.value = "";
    selectedLinkId.value = null;
    return;
  }
  if (!nextNodes.some((node) => node.id === selectedNodeId.value))
    selectedNodeId.value = nextNodes[0]!.id;
  ensureNodePositions(nextNodes);
});
watch(
  selectedNodeId,
  (nodeId) => {
    // Hydrate only when the selected node changes. Watching the config object
    // as well causes a policy edit/save to immediately re-hydrate the form
    // from a reactive snapshot and can make actions appear to leak between
    // nodes. Explicit loads are used after the domain itself is fetched.
    if (nodeId) loadNodeConfig(nodeId);
  },
);
const parallelGroups = computed(() => groupParallelLinks(links.value));
const projectedLinks = computed(() => topologyLines(parallelGroups.value, topologyPosition));

function parallelLinks(link: OspfLink): OspfLink[] {
  return parallelGroups.value.get(nodePairKey(link.from, link.to)) ?? [];
}
function linkGeometry(link: OspfLink) {
  return projectedLinks.value.get(link.id)!;
}
function linkCostInput(link: OspfLink): number {
  return parallelLinks(link)[0]?.cost ?? link.cost;
}
function setLinkCost(link: OspfLink, value: number): void {
  if (!Number.isFinite(value)) return;
  for (const sibling of parallelLinks(link))
    sibling.cost = Math.max(1, Math.min(65535, Math.round(value)));
}
function updateImportPolicy(version: OspfVersion, policy: ChannelPolicy): void {
  ospfImportPolicies.value = { ...ospfImportPolicies.value, [version]: policy };
  // Persist the active editor draft immediately. This keeps each node's
  // policy isolated even when another reactive update (link/runtime refresh)
  // happens before the user switches nodes.
  saveSelectedNodeConfig();
}
function updateExportPolicy(version: OspfVersion, policy: ChannelPolicy): void {
  ospfExportPolicies.value = { ...ospfExportPolicies.value, [version]: policy };
  saveSelectedNodeConfig();
}
function updateExportDefine(
  version: OspfVersion,
  defineId: string | null,
): void {
  ospfExportDefineIds.value = {
    ...ospfExportDefineIds.value,
    [version]: defineId,
  };
  saveSelectedNodeConfig();
}
function copyPolicy(policy: ChannelPolicy): ChannelPolicy {
  return { ...policy, steps: (policy.steps ?? (policy.mode === "form" ? [{ type: "form" as const }] : [])).map(step => ({ ...step })) };
}
function selectedNodeConfigDraft(): OspfNodeConfig {
  return {
      nodeId: selectedNodeId.value,
      enabled: enabled.value,
      versions: [...enabledVersions.value],
      routerId: routerId.value || null,
      importPolicies: {
        ospfv2: copyPolicy(ospfImportPolicies.value.ospfv2),
        ospfv3: copyPolicy(ospfImportPolicies.value.ospfv3),
      },
      exportPolicies: {
        ospfv2: copyPolicy(ospfExportPolicies.value.ospfv2),
        ospfv3: copyPolicy(ospfExportPolicies.value.ospfv3),
      },
      exportDefineIds: { ...ospfExportDefineIds.value },
      bfd: bfd.value,
      gracefulRestart: gracefulRestart.value,
      redistributeStatic: redistributeStatic.value,
      protocolOptions: { ...protocolOptions.value },
      areaOptions: JSON.parse(JSON.stringify(areaOptions.value)) as Record<string, OspfAreaOptions>,
      virtualLinks: JSON.parse(JSON.stringify(virtualLinks.value)) as OspfVirtualLink[],
  };
}
function saveSelectedNodeConfig(): void {
  if (!selectedNodeId.value) return;
  if (!nodeConfigs.value[selectedNodeId.value] && !enabled.value) return;
  nodeConfigs.value = { ...nodeConfigs.value, [selectedNodeId.value]: selectedNodeConfigDraft() };
}
function currentDomainSignature(): string {
  return domainSignature(domainPayload());
}
const hasUnsavedDomainChanges = computed(() => savedDomainSignature.value !== currentDomainSignature());
function confirmDiscardDomainDraft(): boolean {
  if (!hasUnsavedDomainChanges.value) return true;
  return window.confirm("当前 OSPF 域有未保存修改，继续操作会丢弃这些修改。是否继续？");
}
function handleDomainSelectionById(nextDomainId: string): void {
  if (!nextDomainId) return;
  if (!confirmDiscardDomainDraft()) return;
  selectOspfDomain(nextDomainId);
}

function domainPayload(includeLayout = false) {
  // New endpoint drafts are enabled when they are first materialized. Existing
  // endpoint settings remain authoritative, including an intentional disable.
  // Domain membership is explicit. Sending a disabled config for every
  // managed node makes deployment, runtime polling, and topology state scale
  // with the whole inventory and silently turns every node into a member.
  // Enabling a node or creating a link materializes its config in nodeConfigs;
  // untouched nodes stay outside this domain.
  const drafts = { ...nodeConfigs.value };
  if (selectedNodeId.value && (drafts[selectedNodeId.value] || enabled.value)) drafts[selectedNodeId.value] = selectedNodeConfigDraft();
  const available = new Set(nodes.value.map(node => node.id));
  const configs = Object.values(drafts).filter(config => available.has(config.nodeId));
  return {
    inventoryRevision: inventoryRevision.value ?? undefined,
    id: ospfDomainId.value ?? draftDomainId.value,
    name: ospfDomainName.value.trim() || "默认 OSPF 域",
    nodeConfigs: configs,
    links: links.value.map(domainLink),
    draftSavedAt: draftSavedAt.value,
    useActiveCredentials: useActiveCredentials.value || undefined,
    ...(includeLayout ? { layout: nodePosition.value } : {}),
  };
}
function clearOspfDraft(): void {
  connection.clear();
  pathStart.value = null;
  resetRuntime();
  resetConflict();
  storedDraft.value = false;
  useActiveCredentials.value = false;
  draftSavedAt.value = null;
  inventoryRevision.value = domainSnapshot.value?.inventoryRevision ?? null;
  ospfDomainId.value = null;
  draftDomainId.value = makeDraftDomainId();
  ospfDomainName.value = "新 OSPF 域";
  links.value = [];
  selectedLinkId.value = null;
  inspectorTarget.value = { kind: "domain" };
  selectedAreaId.value = null;
  selectedLinkEndpoint.value = "from";
  nodeConfigs.value = {};
  nodePosition.value = cloneDraft(globalNodePosition.value);
  ensureNodePositions();
  if (nodes.value[0]) {
    selectedNodeId.value = nodes.value[0].id;
    loadNodeConfig(selectedNodeId.value);
  }
  savedDomainSignature.value = currentDomainSignature();
}
function selectOspfDomain(domainId: string, latest = false): void {
  const snapshot = domainSnapshot.value;
  if (!snapshot) return;
  const selection = domainSelection(snapshot, domainId, latest);
  const domain = selection.domain;
  if (!domain) return;
  connection.clear();
  resetConflict();
  pathStart.value = null;
  storedDraft.value = selection.stored;
  inventoryRevision.value = selection.revision;
  draftSavedAt.value = selection.draftSavedAt;
  useActiveCredentials.value = selection.useActiveCredentials;
  if (selection.conflict) conflictError.value = "已恢复保存的草稿，但库存已变化。请对比后重新预检。";
  const preserveNode = ospfDomainId.value === domainId && nodes.value.some(node => node.id === selectedNodeId.value);
  ospfDomainId.value = domain.id;
  ospfDomainName.value = domain.name;
  selectedLinkId.value = null;
  inspectorTarget.value = { kind: "domain" };
  selectedAreaId.value = null;
  selectedLinkEndpoint.value = "from";
  links.value = cloneDraft(domain.links).map(editorLink);
  nodeConfigs.value = Object.fromEntries(cloneDraft(domain.nodeConfigs).map(config => [config.nodeId, config]));
  nodePosition.value = cloneDraft({ ...(domain.layout ?? {}), ...globalNodePosition.value });
  resetRuntime();
  ensureNodePositions();
  if (!preserveNode) selectedNodeId.value = nodes.value.find(node => nodeConfigs.value[node.id])?.id ?? nodes.value[0]?.id ?? "";
  if (selectedNodeId.value) loadNodeConfig(selectedNodeId.value);
  savedDomainSignature.value = currentDomainSignature();
  void refreshRuntime();
}
function newOspfDomain(): void {
  if (!confirmDiscardDomainDraft()) return;
  clearOspfDraft();
}
async function deleteOspfDomain(): Promise<void> {
  if (!ospfDomainsReady.value || !ospfDomainId.value || !window.confirm(`确认删除 OSPF 域“${ospfDomainName.value}”？两端邻接将被撤销。`)) return;
  const domainId = ospfDomainId.value;
  ospfActionPending.value = "save";
  try {
    await api(`/api/ospf/${encodeURIComponent(domainId)}`, {
      method: "DELETE",
      body: JSON.stringify({ inventoryRevision: inventoryRevision.value ?? undefined, draftSavedAt: draftSavedAt.value }),
    });
    await loadOspfDomains();
    await loadDashboard(selectedNodeId.value || null, dashboard.value?.selectedPeer?.id ?? null).catch(() => dispatchToast("操作已成功，请刷新节点摘要", "error"));
    dispatchToast("OSPF 域已删除", "success");
  } catch (error) {
    if (needsReconciliation(error)) {
      const saved = await reconcileDomain<OspfDomainListResponse>(
        "/api/ospf", domainId, inventoryRevision.value, { kind: "delete" }, lifetime.signal,
      );
      if (lifetime.signal.aborted) return;
      if (saved) {
        await loadOspfDomains(saved);
        dispatchToast(error.committed ? error.message : "已确认服务端不再包含该 OSPF 域");
        return;
      }
    }
    dispatchToast(handleOspfError(error), "error");
  } finally {
    ospfActionPending.value = null;
  }
}
function removeSelectedLink(): void {
  if (ospfActionPending.value) return;
  if (!selectedLinkId.value) return;
  const link = links.value.find((item) => item.id === selectedLinkId.value);
  if (!link || !window.confirm(`确认删除链路 ${link.from} ↔ ${link.to}？`)) return;
  links.value = links.value.filter((item) => item.id !== selectedLinkId.value);
  selectedLinkId.value = null;
  selectDomainInspector();
}
function prepareApplyDialog(): void {
  if (previewDialog.value?.open) closeOspfPreview();
  const configuredNodeIds = new Set(Object.keys(previewDiffByNode.value).filter(id => previewDiffByNode.value[id]?.checked));
  applyNodes.value = nodes.value
    .filter((node) => configuredNodeIds.has(node.id))
    .map((node) => ({ nodeId: node.id, name: node.name, status: "ready" }));
  applyDialogError.value = "";
  applyCompleted.value = false;
  applyDialogOpen.value = true;
}
function closeApplyDialog(): void {
  if (ospfActionPending.value) return;
  applyDialogOpen.value = false;
}
function focusRuntime(): void {
  openRuntimeDetails("neighbors");
}
async function saveDraftOspf(): Promise<void> {
  if (ospfActionPending.value || !ospfDomainsReady.value) return;
  ospfActionPending.value = "draft";
  try {
    const payload = { ...domainPayload(true), mode: "draft" as const };
    const response = await api<{ domain?: { id: string; name?: string }; inventoryRevision?: number | null }>(
      ospfDomainId.value ? `/api/ospf/${encodeURIComponent(ospfDomainId.value)}` : "/api/ospf",
      {
        method: ospfDomainId.value ? "PUT" : "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      },
    );
    if (response.domain?.id) ospfDomainId.value = response.domain.id;
    if (response.domain?.name) ospfDomainName.value = response.domain.name;
    if (response.inventoryRevision !== undefined) inventoryRevision.value = response.inventoryRevision;
    savedDomainSignature.value = currentDomainSignature();
    await loadOspfDomains();
    dispatchToast("OSPF 草稿已保存，尚未下发节点", "success");
  } catch (error) {
    dispatchToast(handleOspfError(error), "error");
  } finally {
    ospfActionPending.value = null;
  }
}
async function saveOspf(): Promise<void> {
  if (!previewValidated.value) await previewOspf();
  if (previewValidated.value) prepareApplyDialog();
}
async function applyOspf(): Promise<void> {
  if (ospfActionPending.value || !ospfDomainsReady.value || conflictError.value) return;
  const ticket = reviewed.value;
  if (!ticket) {
    closeApplyDialog();
    dispatchToast("配置已变化，请重新预检", "error");
    return;
  }
  const domainId = ospfDomainId.value ?? draftDomainId.value;
  ospfActionPending.value = "save";
  applyDialogError.value = "";
  applyNodes.value = applyNodes.value.map((node) => ({ ...node, status: "applying", detail: undefined }));
  try {
    const payload = {
      ...domainPayload(true),
      mode: "apply" as const,
      ...ticket,
    };
    const existing = ospfDomainId.value !== null && domainSnapshot.value?.activeIds.has(ospfDomainId.value);
    const response = await api<{ domain: { id: string; name?: string }; inventoryRevision?: number | null; deployment?: DeploymentReport }>(
      existing ? `/api/ospf/${encodeURIComponent(domainId)}` : "/api/ospf",
      {
        method: existing ? "PUT" : "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      },
    );
    ospfDomainId.value = response.domain.id;
    ospfDomainName.value = response.domain.name ?? ospfDomainName.value;
    await loadOspfDomains(undefined, true);
    await loadDashboard(selectedNodeId.value || null, dashboard.value?.selectedPeer?.id ?? null).catch(() => dispatchToast("操作已成功，请刷新节点摘要", "error"));
    const results = new Map((response.deployment?.nodeResults ?? []).filter(item => typeof item.nodeId === "string").map((item) => [item.nodeId, item]));
    applyNodes.value = applyNodes.value.map((node) => {
      const result = results.get(node.nodeId);
      if (!result || result.status === "success") return { ...node, status: "success", detail: response.deployment?.transactionId ? `配置已应用 · ${response.deployment.transactionId}` : "配置已应用" };
      if (result.status === "unknown") return { ...node, status: "unknown", detail: result.error ?? "结果未知" };
      if (result.status === "rolled_back" || result.status === "not_attempted" || result.status === "failed") return { ...node, status: result.status, detail: result.error ?? "节点未完成应用" };
      return { ...node, status: "success", detail: "配置已应用" };
    });
    applyCompleted.value = true;
    dispatchToast("OSPF 配置已保存并应用", "success");
  } catch (error) {
    if (needsReconciliation(error)) {
      const saved = await reconcileDomain<OspfDomainListResponse>(
        "/api/ospf", domainId, inventoryRevision.value, { kind: "apply", previewId: ticket.previewId }, lifetime.signal,
      );
      if (lifetime.signal.aborted) return;
      if (saved) {
        ospfDomainId.value = domainId;
        await loadOspfDomains(saved, true);
        applyDialogOpen.value = false;
        dispatchToast(error.committed ? error.message : "已确认服务端 OSPF 配置与预检一致，请查看节点运行态");
        return;
      }
    }
    const message = handleOspfError(error);
    applyDialogError.value = message;
    const outcomeUnknown = error instanceof ApiError && error.unknownOutcome;
    applyCompleted.value = error instanceof ApiError && error.committed;
    const report = error instanceof ApiError ? (error.data as { deployment?: DeploymentReport } | null)?.deployment : undefined;
    applyNodes.value = applyNodes.value.map(node => {
      const result = report?.nodeResults?.find(item => item.nodeId === node.nodeId);
      if (applyCompleted.value) return { ...node, status: "success", detail: message };
      return { ...node, status: result?.status === "rolled_back" ? "rolled_back" : result?.status === "not_attempted" ? "not_attempted" : result?.status === "unknown" || outcomeUnknown ? "unknown" : "failed", detail: result?.error ?? (result?.status === "rolled_back" ? "已恢复原配置" : result?.status === "not_attempted" ? "本次未下发" : message) };
    });
    dispatchToast(message, "error");
  } finally {
    ospfActionPending.value = null;
  }
}
async function previewOspf(): Promise<void> {
  if (ospfActionPending.value || !ospfDomainsReady.value || conflictError.value) return;
  ospfActionPending.value = "preview";
  try {
    stabilizeDraftForSerialization();
    await nextTick();
    const result = await validatePreview();
    if (!result) return;
    if (!previewValidated.value) {
      const failed = result.configs?.find(item => item.validation?.ok === false);
      const detail = failed?.validation?.stderr || failed?.validation?.stdout || result.diagnostics?.[0]?.message;
      dispatchToast(detail ? `OSPF 配置预检失败：${detail}` : previewError.value, "error");
    } else {
      dispatchToast("OSPF 配置预检通过", "success");
    }
    openOspfPreview();
  } catch (error) {
    dispatchToast(handleOspfError(error), "error");
  } finally {
    ospfActionPending.value = null;
  }
}
function loadNodeConfig(nodeId: string): void {
  const config = nodeConfigs.value[nodeId];
  if (!config) {
    enabled.value = false;
    enabledVersions.value = ["ospfv2"];
    routerId.value = nodes.value.find((node) => node.id === nodeId)?.routerId ?? "";
    bfd.value = false;
    gracefulRestart.value = false;
    redistributeStatic.value = false;
    protocolOptions.value = defaultProtocolOptions();
    areaOptions.value = {};
    virtualLinks.value = [];
    // A node without a saved config must start from its own independent
    // policy draft. Otherwise switching from a configured node leaks that
    // node's import/export policy into the new node's editor.
    ospfImportPolicies.value = {
      ospfv2: defaultImportPolicy(),
      ospfv3: defaultImportPolicy(),
    };
    ospfExportPolicies.value = {
      ospfv2: defaultExportPolicy(),
      ospfv3: defaultExportPolicy(),
    };
    ospfExportDefineIds.value = { ospfv2: null, ospfv3: null };
    return;
  }
  enabled.value = config.enabled;
  enabledVersions.value = [...config.versions];
  routerId.value = config.routerId ?? "";
  bfd.value = config.bfd === true;
  gracefulRestart.value = config.gracefulRestart === true;
  redistributeStatic.value = config.redistributeStatic === true;
  // Do not merge into the previous node's draft. Empty or legacy protocol
  // options must still reset to defaults before applying this node's values.
  protocolOptions.value = { ...defaultProtocolOptions(), ...(config.protocolOptions ?? {}) };
  areaOptions.value = JSON.parse(JSON.stringify(config.areaOptions ?? {})) as Record<string, OspfAreaOptions>;
  virtualLinks.value = JSON.parse(JSON.stringify(config.virtualLinks ?? [])) as OspfVirtualLink[];
  ospfImportPolicies.value = {
    ospfv2: copyPolicy(config.importPolicies.ospfv2),
    ospfv3: copyPolicy(config.importPolicies.ospfv3),
  };
  ospfExportPolicies.value = {
    ospfv2: copyPolicy(config.exportPolicies.ospfv2),
    ospfv3: copyPolicy(config.exportPolicies.ospfv3),
  };
  ospfExportDefineIds.value = { ...config.exportDefineIds };
}
function toggleVersion(version: OspfVersion, checked: boolean): void {
  const current = enabledVersions.value;
  if (!checked && current.length === 1) return;
  enabledVersions.value = checked
    ? current.includes(version)
      ? current
      : [...current, version]
    : current.filter((item) => item !== version);
}
const {
  configs: serverPreviewByNode, reviewed, previewValidated, previewDiffByNode, previewError, previewLoading,
  validate: validatePreview, invalidatePreview, scheduleDraftPreview,
} = useOspfPreview({
  active: () => props.active,
  ready: () => ospfDomainsReady.value && !conflictError.value,
  pending: () => !!ospfActionPending.value,
  serialize: () => JSON.stringify(domainPayload()),
});
const displayedConfigPreview = computed(() => serverPreviewByNode.value[selectedNodeId.value] ?? "");

function selectNode(node: OspfNode): void {
  if (ospfActionPending.value) return;
  if (node.id === selectedNodeId.value && inspectorTarget.value.kind === "node") return;
  pathStart.value = null;
  saveSelectedNodeConfig();
  selectedNodeId.value = node.id;
  // An Inspector can show exactly one object editor at a time. Leaving the
  // previous link selected here caused the link editor to stay mounted below
  // the node editor, which made the sidebar overflow or appear to disappear
  // after clicking a topology node.
  selectedLinkId.value = null;
  inspectorTarget.value = { kind: "node", nodeId: node.id };
  selectedAreaId.value = null;
  routerId.value = node.routerId;
  loadNodeConfig(node.id);
  void revealInspector();
}
function removeSelectedNodeFromDomain(): void {
  const nodeId = selectedNodeId.value;
  if (!nodeId || !nodeConfigs.value[nodeId]) return;
  if (selectedNodeLinks.value.length) {
    dispatchToast("请先删除该节点的 OSPF 链路，再从域中移除节点", "error");
    return;
  }
  const node = nodes.value.find((item) => item.id === nodeId);
  if (!window.confirm(`确认将“${node?.name ?? nodeId}”从当前 OSPF 域移除？`)) return;
  const next = { ...nodeConfigs.value };
  delete next[nodeId];
  nodeConfigs.value = next;
  // Do not leave the Inspector pointing at a node that was just removed.
  // Keeping that stale id made the header and draft controls look empty until
  // the user manually selected another node.
  selectedNodeId.value = nodes.value.find((item) => next[item.id])?.id ?? nodes.value[0]?.id ?? "";
  if (selectedNodeId.value) loadNodeConfig(selectedNodeId.value);
  selectDomainInspector();
}
function selectLink(link: OspfLink): void {
  if (ospfActionPending.value || linkConnectMode.value) return;
  // Node fields live in the inspector refs until the next node is selected.
  // Persist them before switching to a link editor so a user can move through
  // the topology without silently losing the current node draft.
  saveSelectedNodeConfig();
  ensureLinkEndpointOptions(link);
  selectedLinkEndpoint.value = selectedNodeId.value === link.to ? "to" : "from";
  selectedLinkId.value = link.id;
  inspectorTarget.value = { kind: "link", linkId: link.id };
  selectedAreaId.value = null;
  void revealInspector();
}
function selectDomainInspector(): void {
  if (ospfActionPending.value) return;
  saveSelectedNodeConfig();
  selectedLinkId.value = null;
  selectedAreaId.value = null;
  inspectorTarget.value = { kind: "domain" };
  void revealInspector();
}
function selectAreaInspector(area: string): void {
  if (ospfActionPending.value) return;
  saveSelectedNodeConfig();
  selectedLinkId.value = null;
  selectedAreaId.value = area;
  inspectorTarget.value = { kind: "area", areaId: area };
  void revealInspector();
}
function openNodeInspector(): void {
  const node = nodes.value.find(item => item.id === selectedNodeId.value) ?? nodes.value[0];
  if (node) selectNode(node);
}
function ospfPolicySummary(policy: ChannelPolicy): string {
  if (policy.mode === "custom") return `Filter · ${availableFilters.value.find(item => item.id === policy.filterId)?.name ?? '尚未选择'}`;
  const action = policy.formAction === "none" ? "禁止" : policy.formAction === "cidr" ? "指定前缀" : "允许全部";
  const count = policy.steps.filter(step => step.type === "function").length;
  return count ? `${count} 个 Function · ${action}` : action;
}
const { interfacesForNode, interfaceSource, discoveryHint } = useLinkInterfaces(
  () => dashboard.value?.inventory.nodes ?? [],
  () => {
    if (!props.active) return [];
    if (showAddLink.value) return [linkSelectionFromId.value, linkSelectionToId.value];
    const link = inspectorTarget.value.kind === "link" && selectedLink.value;
    return link ? [link.from, link.to] : [];
  },
);

function openAddLink(): void {
  if (ospfActionPending.value || !ospfDomainsReady.value) return;
  connection.start();
  void nextTick(() => topologyCanvas.value?.scrollIntoView({ block: "nearest", behavior: scrollBehavior() }));
}
async function revealAddLinkConfig(): Promise<void> {
  await nextTick();
  if (linkSelectionStep.value === "config" && !addLinkPanel.value?.open) addLinkPanel.value?.showModal();
}
function closeAddLink(): void {
  connection.clear();
}
function addLink(): void {
  if (ospfActionPending.value) return;
  const from = linkSelectionFromId.value;
  const to = linkSelectionToId.value;
  if (!from || !to || !linkSelectionFromNode.value || !linkSelectionToNode.value) return;
  const localInterface = linkDraftLocalInterface.value.trim();
  const remoteInterface = linkDraftRemoteInterface.value.trim();
  if (from === to) {
    linkDraftError.value = "本端和对端必须是不同节点";
    return;
  }
  if (!localInterface || !remoteInterface) {
    linkDraftError.value = "请选择两端接口";
    return;
  }
  // Preserve endpoint edits only after the user has confirmed a valid pair.
  if (selectedNodeId.value) saveSelectedNodeConfig();
  const endpointUsesInterface = (link: OspfLink, nodeId: string, interfaceName: string): boolean =>
    (link.from === nodeId && link.localInterface === interfaceName)
    || (link.to === nodeId && link.remoteInterface === interfaceName);
  const localShared = links.value.some((link) => endpointUsesInterface(link, from, localInterface));
  const remoteShared = links.value.some((link) => endpointUsesInterface(link, to, remoteInterface));
  const siblings = links.value.filter(
    (link) => nodePairKey(link.from, link.to) === nodePairKey(from, to),
  );
  const inheritedCost = siblings[0]?.cost ?? 10;
  const id = `ospf_link_${Date.now()}_${links.value.length + 1}`;
  links.value.push({
    id,
    from,
    to,
    area: linkDraftArea.value.trim() || "0.0.0.0",
    localInterface,
    remoteInterface,
    localInterfaceSource: interfaceSource(from, localInterface),
    remoteInterfaceSource: interfaceSource(to, remoteInterface),
    cost: inheritedCost,
    hello: 10,
    dead: 40,
    mode: "active",
    auth: "none",
    // Reusing an interface needs a multi-access OSPF type, but a newly added
    // link has no peer address yet. PtMP discovers peers without requiring a
    // manually entered neighbors block; NBMA remains an explicit advanced
    // choice for networks that require static neighbor addresses.
    options: { type: localShared ? "ptmp" : "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [], passwordOptions: {} },
    localOptions: { type: localShared ? "ptmp" : "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [], passwordOptions: {} },
    remoteOptions: { type: remoteShared ? "ptmp" : "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [], passwordOptions: {} },
  });
  // A link is an explicit request to run OSPF on both endpoints. Persist an
  // enabled config for each side immediately, while retaining all existing
  // per-node policies and protocol settings.
  for (const nodeId of [from, to]) {
    const existing = nodeConfigs.value[nodeId];
    if (existing) {
      nodeConfigs.value[nodeId] = { ...existing, enabled: true };
      continue;
    }
    const node = nodes.value.find((item) => item.id === nodeId);
    nodeConfigs.value[nodeId] = {
      nodeId,
      enabled: true,
      versions: ["ospfv2"],
      routerId: node?.routerId || null,
      importPolicies: { ospfv2: defaultImportPolicy(), ospfv3: defaultImportPolicy() },
      exportPolicies: { ospfv2: defaultExportPolicy(), ospfv3: defaultExportPolicy() },
      exportDefineIds: { ospfv2: null, ospfv3: null },
      bfd: false,
      gracefulRestart: false,
      redistributeStatic: false,
      protocolOptions: {},
      areaOptions: {},
      virtualLinks: [],
    };
  }
  if (selectedNodeId.value === from || selectedNodeId.value === to) {
    loadNodeConfig(selectedNodeId.value);
  }
  for (const existing of links.value) {
    if (existing.id === id) continue;
    const localMatches = endpointUsesInterface(existing, from, localInterface);
    const remoteMatches = endpointUsesInterface(existing, to, remoteInterface);
    if (!localMatches && !remoteMatches) continue;
    if (localMatches) {
      if (existing.from === from && existing.localInterface === localInterface) {
        existing.localOptions = { ...(existing.localOptions ?? existing.options ?? emptyInterfaceOptions()), type: "ptmp" };
        existing.options = { ...(existing.options ?? existing.localOptions), type: "ptmp" };
      } else if (existing.to === from && existing.remoteInterface === localInterface) {
        existing.remoteOptions = { ...(existing.remoteOptions ?? existing.options ?? emptyInterfaceOptions()), type: "ptmp" };
      }
    }
    if (remoteMatches) {
      if (existing.from === to && existing.localInterface === remoteInterface) {
        existing.localOptions = { ...(existing.localOptions ?? existing.options ?? emptyInterfaceOptions()), type: "ptmp" };
        existing.options = { ...(existing.options ?? existing.localOptions), type: "ptmp" };
      } else if (existing.to === to && existing.remoteInterface === remoteInterface) {
        existing.remoteOptions = { ...(existing.remoteOptions ?? existing.options ?? emptyInterfaceOptions()), type: "ptmp" };
      }
    }
  }
  selectedLinkId.value = id;
  selectedLinkEndpoint.value = "from";
  inspectorTarget.value = { kind: "link", linkId: id };
  selectedAreaId.value = null;
  closeAddLink();
  void revealInspector();
}
function startNodeDrag(event: PointerEvent, node: OspfNode): void {
  suppressNodeClickId.value = null;
  if (linkConnectMode.value || ospfActionPending.value || event.button !== 0 || !event.isPrimary || dragging.value) return;
  const target = event.currentTarget as HTMLElement;
  event.preventDefault();
  const pointAtPointer = topologyCanvasPoint(event.clientX, event.clientY);
  if (!pointAtPointer) return;
  const point = nodePosition.value[node.id];
  if (!point || point.locked) return;
  dragging.value = {
    id: node.id,
    start: point,
    dx: pointAtPointer.x - point.x,
    dy: pointAtPointer.y - point.y,
    moved: false,
    pointerId: event.pointerId,
    target,
  };
  target.setPointerCapture(event.pointerId);
}
function dragNode(event: PointerEvent): void {
  const drag = dragging.value;
  if (!drag || event.pointerId !== drag.pointerId) return;
  const point = topologyCanvasPoint(event.clientX, event.clientY);
  if (!point) return;
  const x = Math.max(70, Math.min(TOPOLOGY_WIDTH - 70, point.x - drag.dx));
  const y = Math.max(45, Math.min(TOPOLOGY_HEIGHT - 45, point.y - drag.dy));
  if (!drag.moved && Math.hypot(x - drag.start.x, y - drag.start.y) < 3) return;
  drag.moved = true;
  nodePosition.value = { ...nodePosition.value, [drag.id]: { ...drag.start, x, y } };
}
function handleNodeClick(event: MouseEvent, node: OspfNode): void {
  if (event.detail > 0 && suppressNodeClickId.value === node.id) {
    suppressNodeClickId.value = null;
    return;
  }
  if (linkConnectMode.value) connection.choose(node.id);
  else selectNode(node);
}
function cancelNodeDrag(): void {
  const drag = dragging.value;
  dragging.value = null;
  if (!drag) return;
  if (drag.moved) nodePosition.value = { ...nodePosition.value, [drag.id]: drag.start };
  if (drag.target.hasPointerCapture(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
}
function stopNodeDrag(event: PointerEvent): void {
  const drag = dragging.value;
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (event.type !== "pointerup") return cancelNodeDrag();
  dragging.value = null;
  if (!drag.moved) return;
  suppressNodeClickId.value = drag.id;
  // Save only the moved card. A click, cancelled drag or wire gesture never patches layout.
  const snapshot = { [drag.id]: { ...nodePosition.value[drag.id]! } };
  layoutSaveQueue = layoutSaveQueue.then(() => saveLayout(snapshot));
}
async function saveLayout(snapshot: Record<string, OspfNodePosition> = nodePosition.value): Promise<void> {
  layoutSaving.value = true;
  layoutSaveError.value = "";
  try {
    // Keep the snapshot independent from Vue's reactive proxies and use the
    // current inventory as the client-side allow-list. The server performs a
    // second allow-list check against the managed-node inventory.
    const domainNodeIds = new Set(nodes.value.map((node) => node.id));
    const layout = Object.fromEntries(
      Object.entries(snapshot)
        .filter(([id]) => domainNodeIds.has(id))
        .map(([id, position]) => [
          id,
          {
            x: Number.isFinite(position.x) ? Math.round(position.x) : 0,
            y: Number.isFinite(position.y) ? Math.round(position.y) : 0,
            ...(position.locked === undefined ? {} : { locked: position.locked }),
          },
        ]),
    );
    if (!Object.keys(layout).length) return;
    await api("/api/ospf/layout", {
      method: "PATCH",
      // Layout persistence is a lightweight UI-state write. Do not open the
      // global mutation modal or alter page focus while the user is dragging.
      mutationWait: false,
      body: JSON.stringify({ layout }),
      headers: { "content-type": "application/json" },
    });
    globalNodePosition.value = { ...globalNodePosition.value, ...cloneDraft(layout) };
  } catch (error) {
    layoutSaveError.value = error instanceof Error ? error.message : "布局保存失败";
    dispatchToast(`OSPF 拓扑位置保存失败：${layoutSaveError.value}`, "error");
  } finally {
    layoutSaving.value = false;
  }
}
onMounted(() => {
  window.addEventListener("blur", cancelNodeDrag);
});
async function loadOspfDomains(saved?: OspfDomainListResponse, preferActive = false): Promise<void> {
  const requestGeneration = ++domainRequestGeneration;
  domainAbortController?.abort();
  const controller = new AbortController();
  domainAbortController = controller;
  ospfDomainsState.value = "loading";
  ospfLoadError.value = "";
  try {
    await layoutSaveQueue;
    const response = saved ?? await api<OspfDomainListResponse>("/api/ospf", { signal: controller.signal });
    if (requestGeneration !== domainRequestGeneration || controller.signal.aborted) return;
    const snapshot = readDomains(response);
    domainSnapshot.value = snapshot;
    globalNodePosition.value = cloneDraft(snapshot.layout);
    ospfDomainsState.value = "ready";
    const selected = snapshot.domains.find(item => item.id === ospfDomainId.value) ?? snapshot.domains[0];
    if (!selected) clearOspfDraft();
    else selectOspfDomain(selected.id, preferActive && selected.id === ospfDomainId.value);
  } catch (error) {
    if (requestGeneration !== domainRequestGeneration || controller.signal.aborted) return;
    ospfDomainsState.value = "error";
    ospfLoadError.value = error instanceof Error ? error.message : "OSPF 域加载失败";
  } finally {
    if (requestGeneration === domainRequestGeneration) domainAbortController = null;
  }
}
function protectOspfDraft(event: BeforeUnloadEvent): void {
  if (hasUnsavedDomainChanges.value) { event.preventDefault(); event.returnValue = ""; }
}
function confirmLogout(): boolean {
  return !ospfActionPending.value && (!ospfDomainsReady.value || confirmDiscardDomainDraft());
}
defineExpose({ confirmLogout });
watch(
  () => dashboard.value?.inventory.nodes.map((node) => node.id).join(",") ?? "",
  (_next, previous) => {
    if (!dashboard.value?.inventory.nodes.length) return;
    if (previous) saveSelectedNodeConfig();
    if (ospfDomainId.value) {
      if (!selectedNodeId.value || !nodes.value.some((node) => node.id === selectedNodeId.value)) {
        selectedNodeId.value = nodes.value[0]?.id ?? "";
      }
      if (selectedNodeId.value && nodeConfigs.value[selectedNodeId.value]) loadNodeConfig(selectedNodeId.value);
      // The dashboard and OSPF domain load independently. Once node IDs are
      // available, hydrate the selected endpoint and establish the saved
      // baseline; otherwise the initial empty-node snapshot looks dirty and
      // a harmless first domain switch prompts to discard changes.
      if (selectedNodeId.value && !previous) savedDomainSignature.value = currentDomainSignature();
      return;
    }
    // Preserve an unsaved new domain when Dashboard receives a changed node list.
    ensureNodePositions();
  },
);
onMounted(() => {
  window.addEventListener("beforeunload", protectOspfDraft);
  void loadOspfDomains();
});
onBeforeUnmount(() => {
  lifetime.abort();
  window.removeEventListener("beforeunload", protectOspfDraft);
  resetConflict();
  domainRequestGeneration += 1;
  domainAbortController?.abort();
  window.removeEventListener("blur", cancelNodeDrag);
});
</script>

<template>
  <section class="ospf-workspace" aria-labelledby="ospfTitle">
    <OspfOverview
      :domains="ospfDomains"
      :domain-id="ospfDomainId"
      :domain-name="ospfDomainName"
      :loading-state="ospfDomainsState"
      :load-error="ospfLoadError"
      :node-count="domainMemberCount"
      :link-count="topologyLinks.length"
      :nodes="overviewNodes"
      :action-pending="ospfActionPending"
      :ready="ospfDomainsReady"
      :stored-draft="storedDraft"
      :dirty="hasUnsavedDomainChanges"
      @update:domain-name="ospfDomainName = $event"
      @select="handleDomainSelectionById"
      @new="newOspfDomain"
      @remove="deleteOspfDomain"
      @retry="loadOspfDomains()"
      @preview="previewOspf"
      @runtime="focusRuntime"
      @draft="saveDraftOspf"
      @save="saveOspf"
    />
    <section v-if="conflictError" class="ospf-conflict-panel" role="alert" aria-label="OSPF 版本冲突">
      <p>{{ conflictError }} 本地草稿仍保留。</p>
      <button class="secondary-button" :disabled="conflictPending" type="button" @click="compareOspfConflict">{{ conflictPending ? '正在读取…' : '加载最新版本并对比' }}</button>
      <div v-if="conflictComparison" class="ospf-conflict-comparison">
        <details v-if="conflictComparison.applied || !conflictComparison.draft" open><summary>服务端最新配置</summary><pre>{{ conflictComparison.domain ? credentialSafeSummary(conflictComparison.domain) : '此域尚未应用或已被删除' }}</pre></details>
        <details v-if="conflictComparison.draft" open><summary>服务端已保存草稿</summary><pre>{{ credentialSafeSummary(conflictComparison.draft.domain) }}</pre></details>
        <details><summary>我的草稿</summary><pre>{{ credentialSafeSummary(domainPayload()) }}</pre></details>
        <p v-if="conflictBase?.baseline">保留本地修改时，未重新输入的密码将沿用{{ conflictBase.stored ? '服务端已保存草稿' : '最新生效配置' }}中的值。</p>
        <button v-if="conflictComparison.applied || !conflictComparison.draft" class="secondary-button" type="button" @click="adoptOspfRemote('active')">采用最新配置</button>
        <button v-if="conflictComparison.draft" class="secondary-button" type="button" @click="adoptOspfRemote('draft')">采用已保存草稿</button>
        <button class="secondary-button" type="button" @click="keepOspfConflictDraft">保留草稿并重新预检</button>
      </div>
    </section>
    <div class="ospf-workbench">
    <section class="ospf-topology-panel" :inert="ospfActionPending !== null">
      <div v-if="!showAddLink" class="panel-head">
        <div>
          <h3><UiIcon name="topology" :size="19" />OSPF 拓扑</h3>
          <small>拖动卡片移位，从加号拖出连线</small>
          <span v-if="layoutSaving" class="ospf-layout-status" role="status">位置保存中…</span>
          <span v-else-if="layoutSaveError" class="ospf-layout-status error" role="status" :title="layoutSaveError">布局保存失败</span>
        </div>
        <div class="ospf-topology-actions">
          <button
            class="secondary-button compact-button"
            type="button"
            @click="resetTopologyLayout"
            :disabled="!nodes.length"
          >
            重新排列
          </button>
          <button
            class="secondary-button compact-button"
            type="button"
            @click="pathStart = selectedNodeId"
            :disabled="!selectedNodeId"
          >
            查询路径
          </button>
          <button
            class="secondary-button compact-button add-ospf-link"
            type="button"
            aria-label="＋ 添加链路"
            @click="openAddLink"
            :disabled="nodes.length < 2 || !ospfDomainsReady"
          >
            <UiIcon name="plus" :size="16" />添加链路
          </button>
        </div>
      </div>
      <ConnectionBar v-else protocol="ospf" :step="linkSelectionStep"
        :from="linkSelectionFromNode?.name" :to="linkSelectionToNode?.name"
        @change="connection.change" @edit="revealAddLinkConfig" @cancel="closeAddLink" />
      <div ref="topologyCanvas" class="ospf-topology-canvas topology-surface"
        :class="{ 'choosing-endpoint': linkConnectMode, zoomed: topologyScale > 1 }" v-on="viewportEvents">
        <div class="ospf-topology-world topology-world" :style="worldStyle">
          <svg :viewBox="`0 0 ${TOPOLOGY_WIDTH} ${TOPOLOGY_HEIGHT}`" role="img" aria-label="OSPF 节点拓扑">
          <g v-for="link in topologyLinks" :key="link.id">
            <line
              v-bind="linkGeometry(link)"
              :class="['ospf-link', { selected: selectedLinkId === link.id }]"
            />
            <line
              v-bind="linkGeometry(link)"
              class="ospf-link-hit" data-edge
              @click.stop="selectLink(link)"
            />
          </g>
          <g
            v-for="link in topologyLinks"
            :key="`${link.id}-label`"
            class="ospf-link-label" :class="{ selected: selectedLinkId === link.id }" data-edge
            :transform="`translate(${(linkGeometry(link).x1 + linkGeometry(link).x2) / 2},${(linkGeometry(link).y1 + linkGeometry(link).y2) / 2})`"
          >
            <rect
              x="-34"
              y="-11"
              width="68"
              height="22"
              rx="4"
              @click.stop="selectLink(link)"
            />
            <text text-anchor="middle" y="4" @click.stop="selectLink(link)">
              Cost {{ linkCostInput(link) }}
            </text>
          </g></svg>
        <button
          v-for="link in topologyLinks"
          :key="`${link.id}-hit-button`"
          type="button"
          class="ospf-link-hit-button"
          :disabled="linkConnectMode || !!ospfActionPending"
          :aria-label="`编辑 ${link.from} 到 ${link.to} 的 OSPF 链路`"
          :data-link-id="link.id"
          :style="{
            left: `${((linkGeometry(link).x1 + linkGeometry(link).x2) / 2 / TOPOLOGY_WIDTH) * 100}%`,
            top: `${((linkGeometry(link).y1 + linkGeometry(link).y2) / 2 / TOPOLOGY_HEIGHT) * 100}%`,
          }"
          @pointerdown.stop
          @click.stop.prevent="selectLink(link)"
        />
        <button
          v-for="node in nodes"
          :key="node.id"
          type="button"
          class="ospf-topology-node"
          :data-topology-node="node.id"
          :title="node.name + (linkConnectMode ? ' · 选择端点' : ' · 点击编辑，拖动移位')"
          :draggable="false"
          :class="{
            selected: inspectorTarget.kind === 'node' && selectedNodeId === node.id,
            dragging: dragging?.id === node.id,
            'connect-source': showAddLink && linkSelectionFromId === node.id,
            'connect-target': showAddLink && (linkSelectionStep === 'a' || (linkSelectionStep === 'b' && linkSelectionFromId !== node.id)),
            'connect-target-selected': showAddLink && linkSelectionStep === 'config' && linkSelectionToId === node.id,
          }"
          :style="{
            left: `${(topologyPosition(node.id).x / TOPOLOGY_WIDTH) * 100}%`,
            top: `${(topologyPosition(node.id).y / TOPOLOGY_HEIGHT) * 100}%`,
          }"
          @pointerdown.stop="startNodeDrag($event, node)"
          @pointermove.stop="dragNode"
          @pointerup.stop.prevent="stopNodeDrag"
          @pointercancel.stop.prevent="stopNodeDrag"
          @lostpointercapture.stop="stopNodeDrag"
          @dragstart.prevent
          @click.stop.prevent="handleNodeClick($event, node)"
        >
          <span v-if="showAddLink && linkSelectionFromId === node.id" class="ospf-node-endpoint-badge ospf-node-endpoint-a">A</span>
          <span v-else-if="showAddLink && !linkConnectMode && linkSelectionToId === node.id" class="ospf-node-endpoint-badge ospf-node-endpoint-b">B</span>
          <span class="ospf-node-status" :class="{ enabled: nodeConfigs[node.id]?.enabled, error: runtimeLoadError || runtimeByNode[node.id]?.error }" />
          <strong>{{ node.name }}</strong>
          <small>{{ node.routerId }}</small>
          <em v-if="!nodeConfigs[node.id]">未加入域</em>
          <em v-else-if="!nodeConfigs[node.id]?.enabled">已停用</em>
          <em v-else-if="runtimeLoadError || runtimeByNode[node.id]?.error">运行态获取失败</em>
          <em v-else-if="!runtimeByNode[node.id]">等待运行数据</em>
          <em v-else>{{ node.neighbors }} 邻居 · {{ node.routes }} 路由</em>
        </button>
        <TopologyConnector :nodes="nodes" :position="topologyPosition" :offset="89" :half-height="40"
          :from="linkConnectMode ? linkSelectionFromId : null"
          :disabled="!active || !ospfDomainsReady || !!ospfActionPending || !!dragging"
          @choose="connection.port" @connect="connection.connect" />
        </div>
        <TopologyControls protocol="ospf" :scale="topologyScale" :nodes="nodes" :choosing="linkConnectMode" :first="linkSelectionFromId" :links="linkChoices"
          @zoom="zoomTopology" @center="centerTopologyView" @locate="locateNode" @edit="editLink" />
      </div>
      <dialog ref="addLinkPanel" class="form-dialog ospf-add-link" aria-labelledby="ospfCreateLinkTitle" @cancel.prevent="closeAddLink">
        <form v-if="linkSelectionFromNode && linkSelectionToNode" @submit.prevent="addLink">
          <FormHeader title-id="ospfCreateLinkTitle" title="添加 OSPF 链路" icon="link" close-label="关闭添加链路" @close="closeAddLink">
            确认两端接口。创建后会在当前草稿中启用两个端点。
          </FormHeader>
          <div class="form-body">
            <div class="dialog-grid ospf-add-link-grid">
              <div class="field">
                <button class="link-endpoint" type="button" title="重新选择端点 A" @click="connection.change('a')">
                  <b>A</b><span>{{ linkSelectionFromNode.name }}</span><UiIcon name="edit" :size="14" />
                </button>
                <label for="newLinkInterfaceA">本端接口</label>
                <OspfInterfaceField id="newLinkInterfaceA" :key="linkSelectionFromNode.id" v-model="linkDraftLocalInterface"
                  :node-name="linkSelectionFromNode.name" :choices="interfacesForNode(linkSelectionFromNode.id)" />
                <small class="field-hint" role="status">{{ discoveryHint(linkSelectionFromNode.id) }}</small>
              </div>
              <div class="field">
                <button class="link-endpoint" type="button" title="重新选择端点 B" @click="connection.change('b')">
                  <b>B</b><span>{{ linkSelectionToNode.name }}</span><UiIcon name="edit" :size="14" />
                </button>
                <label for="newLinkInterfaceB">对端接口</label>
                <OspfInterfaceField id="newLinkInterfaceB" :key="linkSelectionToNode.id" v-model="linkDraftRemoteInterface"
                  :node-name="linkSelectionToNode.name" :choices="interfacesForNode(linkSelectionToNode.id)" />
                <small class="field-hint" role="status">{{ discoveryHint(linkSelectionToNode.id) }}</small>
              </div>
              <div class="field full-width">
                <label for="newLinkArea">Area</label>
                <input id="newLinkArea" v-model="linkDraftArea" placeholder="0.0.0.0" />
              </div>
            </div>
            <p v-if="linkDraftError" class="ospf-form-error" role="alert">{{ linkDraftError }}</p>
          </div>
          <div class="dialog-actions form-footer ospf-add-link-actions">
            <button class="secondary-button" type="button" @click="closeAddLink">取消</button>
            <button class="primary-button" type="submit">创建链路</button>
          </div>
        </form>
      </dialog>
    </section>
    <aside id="ospf-inspector" ref="inspectorElement" class="ospf-inspector" :inert="ospfActionPending !== null">
      <div class="ospf-inspector-head">
        <div>
          <h3>{{ inspectorTarget.kind === 'link' ? '链路配置' : inspectorTarget.kind === 'node' ? '节点配置' : inspectorTarget.kind === 'area' ? 'Area 配置' : 'OSPF 域' }}</h3>
          <p class="ospf-object-name">{{ inspectorTarget.kind === 'node' ? selectedNode?.name : inspectorTarget.kind === 'link' && selectedLink ? `${nodes.find(node => node.id === selectedLink!.from)?.name} ↔ ${nodes.find(node => node.id === selectedLink!.to)?.name}` : inspectorTarget.kind === 'area' ? `Area ${selectedAreaId}` : ospfDomainName }}</p>
          <small v-if="hasUnsavedDomainChanges" class="ospf-draft-badge">有未保存修改</small>
          <small v-else-if="storedDraft" class="ospf-draft-badge">草稿已保存，尚未应用</small>
          <small v-else-if="ospfDomainId" class="ospf-saved-badge">已保存</small>
          <small v-else-if="ospfDomainsReady" class="ospf-draft-badge">新建域，尚未保存</small>
        </div>
        <div class="ospf-inspector-head-actions">
          <button v-if="displayedConfigPreview" class="secondary-button compact-button" type="button" @click="openOspfPreview">全屏查看</button>
          <button v-if="inspectorTarget.kind !== 'domain'" class="icon-button" type="button" title="返回域摘要" aria-label="返回 OSPF 域摘要" @click="selectDomainInspector">×</button>
        </div>
      </div>
      <button class="secondary-button ospf-mobile-back" type="button" @click="topologyCanvas?.scrollIntoView({ block: 'start' })">返回拓扑继续选择</button>
      <nav class="ospf-inspector-nav" aria-label="OSPF 对象导航">
        <button type="button" :class="{ active: inspectorTarget.kind === 'domain' }" @click="selectDomainInspector">域摘要</button>
        <button type="button" :disabled="!nodes.length" :class="{ active: inspectorTarget.kind === 'node' }" @click="openNodeInspector">节点</button>
        <button type="button" :disabled="!topologyLinks.length" :class="{ active: inspectorTarget.kind === 'link' }" @click="(selectedLink ?? selectedNodeLinks[0] ?? topologyLinks[0]) && selectLink((selectedLink ?? selectedNodeLinks[0] ?? topologyLinks[0])!)">链路</button>
        <button type="button" :class="{ active: inspectorTarget.kind === 'area' }" @click="selectAreaInspector(configuredAreas[0] ?? '0.0.0.0')">Area</button>
      </nav>
      <section v-if="selectedNode && showNodePanel" v-show="inspectorTarget.kind === 'node'"
        class="ospf-runtime ospf-inspector-runtime-summary" aria-label="当前节点运行态摘要">
        <button type="button" class="runtime-summary-card" @click="openRuntimeDetails('neighbors')"><strong>{{ hasSelectedRuntime ? selectedRuntime.neighbors : "—" }}</strong><span>邻居</span></button>
        <button type="button" class="runtime-summary-card" @click="openRuntimeDetails('routes')"><strong>{{ hasSelectedRuntime ? selectedRuntime.routes : "—" }}</strong><span>OSPF 路由</span></button>
        <button type="button" class="runtime-summary-card" @click="openRuntimeDetails('areas')"><strong>{{ hasSelectedRuntime ? runtimeAreaCount : "—" }}</strong><span>实际 Area</span></button>
        <p v-if="selectedRuntimeError" class="field-error ospf-runtime-error" role="alert">
          {{ selectedRuntimeError }}
          <button class="secondary-button compact-button" type="button" @click="refreshRuntime">重试</button>
        </p>
      </section>
      <div class="ospf-inspector-body">
      <section v-if="inspectorTarget.kind === 'domain' || inspectorTarget.kind === 'area'" class="ospf-domain-inspector">
        <div class="ospf-domain-health-strip"><strong>{{ domainMemberCount }} 个节点</strong><span>{{ topologyLinks.length }} 条链路 · {{ configuredAreas.length }} 个 Area</span></div>
        <div v-if="inspectorTarget.kind === 'domain'" class="ospf-setup-card">
          <ol class="ospf-setup-steps" aria-label="OSPF 配置步骤">
            <li v-for="(label, index) in ['建立链路', '预检', '确认应用']" :key="label"
              :class="{ done: index + 1 < setup.step, active: index + 1 === setup.step }"
              :aria-current="index + 1 === setup.step ? 'step' : undefined">{{ label }}</li>
          </ol>
          <h4>{{ setup.title }}</h4>
          <p>{{ setup.detail }}</p>
          <button class="primary-button" type="button" :disabled="ospfActionPending !== null || !ospfDomainsReady" @click="startNextOspfStep">{{ setup.action }}</button>
        </div>
        <div class="ospf-area-inspector">
          <div class="ospf-subheading"><div><h4>Area 管理</h4><small>Area 属于域级配置，链路只引用 Area。</small></div><button class="secondary-button compact-button" type="button" @click="addArea">＋ 添加 Area</button></div>
          <div v-for="area in configuredAreas" :key="`inspector-area-${area}`" class="ospf-area-card" :class="{ selected: selectedAreaId === area }" @click="selectAreaInspector(area)">
            <div class="ospf-subheading"><strong>Area {{ area }}</strong><span class="field-hint">{{ links.filter((link) => link.area === area).length }} 条链路</span><button v-if="area !== '0.0.0.0'" class="danger-button compact-button" type="button" @click.stop="removeArea(area)">删除</button></div>
            <div class="ospf-area-summary"><span>{{ ensureAreaOptions(area).stub ? 'Stub' : ensureAreaOptions(area).nssa ? 'NSSA' : 'Normal' }}</span><span>{{ new Set(links.filter((link) => link.area === area).flatMap((link) => [link.from, link.to])).size }} 个节点</span><span>{{ (ensureAreaOptions(area).networks ?? []).length }} Networks</span></div>
            <div v-if="selectedAreaId === area" class="ospf-area-compact-fields">
              <label class="checkbox-inline"><input v-model="ensureAreaOptions(area).stub" type="checkbox" /> Stub</label><label class="checkbox-inline"><input v-model="ensureAreaOptions(area).nssa" type="checkbox" /> NSSA</label><label class="checkbox-inline"><input v-model="ensureAreaOptions(area).translator" type="checkbox" /> Translator</label><label class="field">Default Cost<input v-model.number="ensureAreaOptions(area).defaultCost" type="number" inputmode="numeric" min="1" /></label>
              <label class="field area-wide">Networks<input :value="areaListText(area, 'networks')" placeholder="192.0.2.0/24，多个前缀用逗号分隔" @input="setAreaListText(area, 'networks', ($event.currentTarget as HTMLInputElement).value)" /></label>
            </div>
          </div>
          <details v-if="selectedAreaId" :key="selectedAreaId" class="ospf-area-advanced-details">
            <summary>Area 高级选项 · {{ selectedAreaId }}</summary>
            <div class="ospf-advanced-grid">
              <label class="checkbox-inline"><input v-model="ensureAreaOptions(selectedAreaId!).defaultNssa" type="checkbox" /> Default NSSA</label>
              <label class="field">Summary<select v-model="ensureAreaOptions(selectedAreaId!).summary"><option :value="null">默认</option><option :value="true">启用</option><option :value="false">禁用</option></select></label>
              <label class="field">Default Cost2<input v-model.number="ensureAreaOptions(selectedAreaId!).defaultCost2" type="number" inputmode="numeric" min="1" /></label>
              <label class="field">Translator Stability<input v-model.number="ensureAreaOptions(selectedAreaId!).translatorStability" type="number" inputmode="numeric" min="1" /></label>
            </div>
            <OspfAreaEntries :options="ensureAreaOptions(selectedAreaId!)" hide-networks
              @add="addAreaEntry(selectedAreaId!, $event)" @remove="(key, index) => removeAreaEntry(selectedAreaId!, key, index)" />
            <OspfVirtualLinks v-model="virtualLinks" @add="addVirtualLink" />
          </details>
          <p v-if="!configuredAreas.length" class="field-hint">尚未创建 Area。创建后可在此配置类型、前缀、默认 Cost 和 Virtual Link。</p>
        </div>
      </section>
      <div v-if="inspectorTarget.kind === 'link' && selectedLink" class="ospf-link-editor">
        <div class="ospf-link-endpoints">
          <div v-for="side in (['from', 'to'] as const)" :key="side" class="field">
            <label :for="'ospf-interface-' + side" :title="endpointNames[side]">{{ endpointNames[side] }} · 接口</label>
            <OspfInterfaceField
              :id="'ospf-interface-' + side"
              :key="selectedLink.id"
              v-model="selectedLink[side === 'from' ? 'localInterface' : 'remoteInterface']"
              :node-name="endpointNames[side]"
              :choices="interfacesForNode(selectedLink[side])"
              @source="selectedLink[side === 'from' ? 'localInterfaceSource' : 'remoteInterfaceSource'] = $event"
            />
            <small>{{ selectedLink[side === 'from' ? 'localInterfaceSource' : 'remoteInterfaceSource'] === 'discovered' ? '已自动发现' : '手动指定或回退输入' }}</small>
          </div>
        </div>
        <h4 class="ospf-group-title">两端共享参数</h4>
        <label class="field">
          Area
          <input v-model="selectedLink.area" placeholder="0.0.0.0" pattern="(?:0|[1-9][0-9]{0,2})(?:[.](?:0|[1-9][0-9]{0,2})){3}" />
        </label>
        <label class="field">
          节点对 Cost
          <input :value="linkCostInput(selectedLink)" type="number" inputmode="numeric" min="1" max="65535"
            @input="setLinkCost(selectedLink, Number(($event.currentTarget as HTMLInputElement).value))" />
        </label>
        <label class="field">Hello<input v-model.number="selectedLink.hello" type="number" inputmode="numeric" min="1" max="65535" /></label>
        <label class="field">Dead<input v-model.number="selectedLink.dead" type="number" inputmode="numeric" min="1" max="65535" /></label>
        <label class="field">
          认证
          <select v-model="selectedLink.auth">
            <option value="none">无</option>
            <option value="simple">简单密码</option>
            <option value="md5">MD5</option>
            <option value="ipsec" disabled>IPsec（BIRD 不支持）</option>
          </select>
        </label>
        <p v-if="selectedLink.auth === 'ipsec'" class="field-hint ospf-ipsec-warning" role="alert">
          此链路保留了旧的 IPsec 认证配置。BIRD 不支持 OSPF IPsec，预检和保存会拒绝。请改用 Simple 或 MD5。
        </p>
        <label class="checkbox-inline ospf-checkbox">
          <input v-model="selectedLink.mode" type="checkbox" true-value="passive" false-value="active" />
          <span>Passive</span>
        </label>
        <details class="ospf-link-advanced">
          <summary>接口高级选项</summary>
          <div class="ospf-endpoint-mode" role="group" aria-label="正在编辑的 OSPF 端点">
            <button v-for="side in (['from', 'to'] as const)" :key="side" type="button"
              :aria-pressed="selectedLinkEndpoint === side" :title="endpointNames[side]"
              @click="selectedLinkEndpoint = side">
              <b>{{ side === 'from' ? 'A' : 'B' }}</b><span>{{ endpointNames[side] }}</span>
            </button>
          </div>
          <p class="field-hint">以下参数只修改所选端点，留空使用 BIRD 默认值。</p>
          <h4 class="ospf-group-title">网络与邻居</h4>
          <div class="ospf-advanced-grid">
            <label class="field">网络类型<select v-model="selectedLinkOptions!.type"><option :value="undefined">自动</option><option value="broadcast">Broadcast</option><option value="ptp">Point-to-point</option><option value="nbma">NBMA</option><option value="ptmp">Point-to-multipoint</option></select></label>
            <label class="field">Instance ID<input v-model.number="selectedLinkOptions!.instanceId" type="number" inputmode="numeric" min="0" max="255" /></label>
            <label class="field">Priority<input v-model.number="selectedLinkOptions!.priority" type="number" inputmode="numeric" min="0" max="255" /></label>
            <label class="field">ECMP 权重<input v-model.number="selectedLinkOptions!.ecmpWeight" type="number" inputmode="numeric" min="1" max="256" /></label>
            <label class="field area-wide">NBMA/PtMP 邻居（逗号分隔，可加 eligible）<input :value="neighborText(selectedLink)" @input="setNeighborText(selectedLink, ($event.currentTarget as HTMLInputElement).value)" placeholder="192.0.2.2 eligible, 192.0.2.3" /></label>
          </div>
          <details class="ospf-option-group">
            <summary>计时器<small>Poll、Retransmit、Dead 计时方式</small></summary>
            <div class="ospf-advanced-grid">
              <label class="field">Poll（秒）<input v-model.number="selectedLinkOptions!.poll" type="number" inputmode="numeric" min="1" /></label>
              <label class="field">Retransmit（秒）<input v-model.number="selectedLinkOptions!.retransmit" type="number" inputmode="numeric" min="2" /></label>
              <label class="field">Transmit Delay（秒）<input v-model.number="selectedLinkOptions!.transmitDelay" type="number" inputmode="numeric" min="1" /></label>
              <label class="field">Wait（秒）<input v-model.number="selectedLinkOptions!.wait" type="number" inputmode="numeric" min="2" /></label>
              <label class="field">Dead 计时方式<select v-model="selectedLinkOptions!.deadMode"><option value="count">倍数（默认）</option><option value="seconds">固定秒数</option></select></label>
            </div>
          </details>
          <details class="ospf-option-group">
            <summary>报文与传输<small>缓冲、包长、TTL 与发送优先级</small></summary>
            <div class="ospf-advanced-grid">
              <label class="field">接收缓冲<select v-model="selectedLinkOptions!.rxBuffer"><option :value="null">动态</option><option value="normal">Normal</option><option value="large">Large</option></select></label>
              <label class="field">发送包长度<input v-model.number="selectedLinkOptions!.txLength" type="number" inputmode="numeric" min="256" /></label>
              <label class="field">TTL 安全<select v-model="selectedLinkOptions!.ttlSecurity"><option value="off">关闭</option><option value="on">收发启用</option><option value="tx-only">仅发送</option></select></label>
              <label class="field">TX Class<input v-model.number="selectedLinkOptions!.txClass" type="number" inputmode="numeric" min="0" max="255" /></label>
              <label class="field">TX DSCP<input v-model.number="selectedLinkOptions!.txDscp" type="number" inputmode="numeric" min="0" max="63" /></label>
              <label class="field">TX Priority<input v-model.number="selectedLinkOptions!.txPriority" type="number" inputmode="numeric" min="0" max="7" /></label>
            </div>
          </details>
          <details class="ospf-option-group">
            <summary>链路选项<small>BFD、物理链路检查与广播</small></summary>
            <div class="ospf-advanced-grid">
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.linkLsaSuppression" type="checkbox" /> 抑制 Link-LSA（OSPFv3）</label>
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.strictNonbroadcast" type="checkbox" /> Strict Nonbroadcast</label>
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.realBroadcast" type="checkbox" /> 使用真实广播（OSPFv2）</label>
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.ptpNetmask" type="checkbox" /> PTP Netmask（OSPFv2）</label>
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.ptpAddress" type="checkbox" /> PTP Address（OSPFv2）</label>
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.checkLink" type="checkbox" /> 检查物理链路</label>
              <label class="checkbox-inline"><input v-model="selectedLinkOptions!.bfd" type="checkbox" /> 接口 BFD（覆盖节点设置）</label>
            </div>
          </details>
          <h4 class="ospf-group-title">端点认证</h4>
          <OspfPasswordFields v-model="selectedLinkOptions!.password" :options="ensurePasswordOptions(selectedLinkOptions!)" />
        </details>
        <div class="ospf-link-actions">
          <button class="text-danger-button" type="button" @click="removeSelectedLink">删除此链路</button>
          <button class="secondary-button compact-button" type="button" title="关闭编辑" @click="selectDomainInspector">返回域配置</button>
        </div>
      </div>

    <div v-show="showNodePanel" class="ospf-layout" :inert="ospfActionPending !== null">
      <aside class="ospf-node-panel">
        <div class="panel-head">
          <div>
            <h3>{{ inspectorTarget.kind === 'domain' ? '选择受管节点' : '切换节点' }}</h3>
            <small>{{ domainMemberCount }} 个域成员 / {{ nodes.length }} 个可用节点</small>
          </div>
        </div>
        <input
          v-model="search"
          class="ospf-search"
          type="search"
          placeholder="搜索节点名称或 Router ID"
          aria-label="搜索 OSPF 节点"
        />
        <div class="ospf-node-list">
          <button
            v-for="node in filteredNodes"
            :key="node.id"
            type="button"
            class="ospf-node-row"
            :class="{ selected: node.id === selectedNodeId }"
            @click="selectNode(node)"
          >
            <span class="ospf-node-main"
              ><strong>{{ node.name }}</strong
              ><small>{{ node.routerId }} · {{ nodeConfigs[node.id]?.enabled ? '已启用' : '未启用' }}</small></span
            ><span class="ospf-node-stats"
              ><em :class="runtimeStateClass(node.v2)">v2 {{ node.v2 }}</em
              ><em :class="runtimeStateClass(node.v3)">v3 {{ node.v3 }}</em
              ><small v-if="runtimeLoadError || runtimeByNode[node.id]?.error">运行态获取失败</small>
              <small v-else-if="runtimeByNode[node.id]">{{ node.neighbors }} 邻居 · {{ node.routes }} 路由</small>
              <small v-else>暂无运行数据</small></span
            >
          </button>
        </div>
      </aside>
      <section v-show="inspectorTarget.kind === 'node'" class="ospf-editor">
        <div class="ospf-editor-head">
          <div>
            <h3>{{ selectedNode?.name }}</h3>
            <span>{{ selectedNode?.routerId }}</span>
          </div>
          <div class="ospf-node-membership-actions">
            <label class="switch-label"
              ><input v-model="enabled" type="checkbox" /><span
                >启用 OSPF</span
              ></label
            ><button v-if="nodeConfigs[selectedNodeId]" class="danger-button compact-button" type="button" :disabled="ospfActionPending !== null" @click="removeSelectedNodeFromDomain">从域移除</button>
          </div>
        </div>
        <div class="ospf-form-grid">
          <div class="field">
            <span id="ospfVersionLabel" class="field-label">协议版本（可多选）</span>
            <div class="ospf-version-checks" role="group" aria-labelledby="ospfVersionLabel">
              <label
                ><input
                  type="checkbox"
                  :checked="enabledVersions.includes('ospfv2')"
                  @change="
                    toggleVersion(
                      'ospfv2',
                      ($event.currentTarget as HTMLInputElement).checked,
                    )
                  "
                /><span>OSPFv2 · IPv4</span></label
              ><label
                ><input
                  type="checkbox"
                  :checked="enabledVersions.includes('ospfv3')"
                  @change="
                    toggleVersion(
                      'ospfv3',
                      ($event.currentTarget as HTMLInputElement).checked,
                    )
                  "
                /><span>OSPFv3 · IPv6</span></label
              >
            </div>
          </div>
          <div class="field">
            <label for="ospf-router-id">Router ID</label
            ><input id="ospf-router-id" v-model="routerId" placeholder="留空自动选择" />
          </div>
        </div>
        <p class="ospf-link-config-hint">
          在拓扑中点选线路可修改两端接口、Area 和 Cost。
        </p>
        <div class="ospf-options">
          <label><input v-model="bfd" type="checkbox" /> BFD 快速检测</label
          ><label><input v-model="gracefulRestart" type="checkbox" /> Graceful Restart</label
          ><label><input v-model="redistributeStatic" type="checkbox" /> 重分发静态路由</label>
        </div>
        <div
          v-for="ospfVersion in enabledVersions"
          :key="ospfVersion"
          class="ospf-version-policy"
        >
          <div class="ospf-version-heading">
            <strong>{{
              ospfVersion === "ospfv2" ? "OSPFv2 / IPv4" : "OSPFv3 / IPv6"
            }}</strong
            ><small>独立的导入与导出策略</small>
          </div>
          <div class="ospf-policy-grid">
            <details class="channel-policy-disclosure"><summary><strong>导入策略（Import）</strong><span>{{ ospfPolicySummary(ospfImportPolicies[ospfVersion]) }}</span></summary>
            <PolicyEditor
              :key="`${selectedNodeId}-${ospfVersion}-import`"
              :family="ospfVersion === 'ospfv2' ? 'ipv4' : 'ipv6'"
              direction="import"
              :policy="ospfImportPolicies[ospfVersion]"
              :export-define-id="ospfExportDefineIds[ospfVersion]"
              :functions="availableFunctions"
              :filters="availableFilters"
              :defines="availableDefinesForVersion(ospfVersion)"
              :disabled="!enabled"
              :show-policy-action="false"
              @update:policy="updateImportPolicy(ospfVersion, $event)"
            /></details><details class="channel-policy-disclosure"><summary><strong>导出策略（Export）</strong><span>{{ ospfPolicySummary(ospfExportPolicies[ospfVersion]) }}</span></summary><PolicyEditor
              :key="`${selectedNodeId}-${ospfVersion}-export`"
              :family="ospfVersion === 'ospfv2' ? 'ipv4' : 'ipv6'"
              direction="export"
              :policy="ospfExportPolicies[ospfVersion]"
              :export-define-id="ospfExportDefineIds[ospfVersion]"
              :functions="availableFunctions"
              :filters="availableFilters"
              :defines="availableDefinesForVersion(ospfVersion)"
              :disabled="!enabled"
              :show-policy-action="false"
              @update:policy="updateExportPolicy(ospfVersion, $event)"
              @update:export-define-id="updateExportDefine(ospfVersion, $event)"
            /></details>
          </div>
        </div>
        <details class="ospf-advanced">
          <summary>高级协议选项</summary>
          <div class="ospf-advanced-grid">
            <label class="checkbox-inline"><input v-model="protocolOptions.rfc1583compat" type="checkbox" /> RFC 1583 兼容</label>
            <label class="checkbox-inline"><input v-model="protocolOptions.rfc5838" type="checkbox" /> RFC 5838 地址族扩展</label>
            <label class="checkbox-inline"><input v-model="protocolOptions.stubRouter" type="checkbox" /> Stub Router</label>
            <label class="checkbox-inline"><input v-model="protocolOptions.mergeExternal" type="checkbox" /> 合并外部路由</label>
            <label class="field">Instance ID<input v-model.number="protocolOptions.instanceId" type="number" inputmode="numeric" min="0" max="255" placeholder="默认" /></label>
            <label class="field">Tick（秒）<input v-model.number="protocolOptions.tick" type="number" inputmode="numeric" min="1" placeholder="1" /></label>
            <label class="field">ECMP<select v-model="protocolOptions.ecmp"><option :value="null">默认</option><option :value="true">启用</option><option :value="false">禁用</option></select></label>
            <label class="field">ECMP 最大下一跳<input v-model.number="protocolOptions.ecmpLimit" type="number" inputmode="numeric" min="1" placeholder="16" /></label>
            <label class="field">Graceful Restart<select v-model="protocolOptions.gracefulRestartMode"><option value="aware">仅辅助（默认）</option><option value="on">启用</option><option value="off">禁用</option></select></label>
            <label class="field">重启等待（秒）<input v-model.number="protocolOptions.gracefulRestartTime" type="number" inputmode="numeric" min="1" placeholder="120" /></label>
          </div>
          <div v-if="inspectorTarget.kind === 'node'" class="ospf-area-advanced">
            <div class="ospf-subheading"><h4>Area 管理</h4><button class="secondary-button compact-button" type="button" @click="addArea">＋ 添加 Area</button></div>
            <div v-for="area in configuredAreas" :key="area" class="ospf-area-card">
              <div class="ospf-subheading"><strong>Area {{ area }}</strong><button v-if="area !== '0.0.0.0'" class="danger-button compact-button" type="button" @click="removeArea(area)">删除 Area</button></div>
              <label class="checkbox-inline"><input v-model="ensureAreaOptions(area).stub" type="checkbox" /> Stub</label>
              <label class="checkbox-inline"><input v-model="ensureAreaOptions(area).nssa" type="checkbox" /> NSSA</label>
              <label class="checkbox-inline"><input v-model="ensureAreaOptions(area).translator" type="checkbox" /> Translator</label>
              <label class="checkbox-inline"><input v-model="ensureAreaOptions(area).defaultNssa" type="checkbox" /> Default NSSA</label>
              <label class="field">Summary<select v-model="ensureAreaOptions(area).summary"><option :value="null">默认</option><option :value="true">启用</option><option :value="false">禁用</option></select></label>
              <label class="field">Default Cost<input v-model.number="ensureAreaOptions(area).defaultCost" type="number" inputmode="numeric" min="1" /></label>
              <label class="field">Default Cost2<input v-model.number="ensureAreaOptions(area).defaultCost2" type="number" inputmode="numeric" min="1" /></label>
              <label class="field">Translator Stability<input v-model.number="ensureAreaOptions(area).translatorStability" type="number" inputmode="numeric" min="1" /></label>
              <OspfAreaEntries :options="ensureAreaOptions(area)"
                @add="addAreaEntry(area, $event)" @remove="(key, index) => removeAreaEntry(area, key, index)" />
            </div>
          </div>
          <OspfVirtualLinks v-model="virtualLinks" @add="addVirtualLink" />
          <p class="field-hint">未填写的项目使用 BIRD 默认值。Networks、External 和 Stubnet 支持按 OSPFv2/v3 地址族填写 IPv4 或 IPv6 前缀。</p>
        </details>
      </section>
      <p v-if="previewError" class="field-error" role="alert">
        {{ previewError }}
        <button class="secondary-button compact-button" type="button" @click="scheduleDraftPreview">重试预览</button>
      </p>
      <p v-else-if="previewLoading" class="field-hint" role="status">正在生成配置预览…</p>
    </div>

      </div>
    </aside>

    </div>
    <OspfRuntimeDrawer
      :open="runtimeDetailKind !== null"
      :kind="runtimeDetailKind"
      :node-name="selectedNode?.name ?? ''"
      :router-id="selectedNode?.routerId ?? ''"
      :neighbors="selectedRuntime.neighborDetails"
      :routes="selectedRuntime.routeDetails"
      :routes-truncated="selectedRuntime.routesTruncated"
      :neighbor-count="selectedRuntime.neighbors"
      :route-count="selectedRuntime.routes"
      :neighbor-details-unavailable="neighborDetailsUnavailable"
      :route-details-unavailable="routeDetailsUnavailable"
      :areas="selectedAreaDetails"
      :protocols="selectedRuntime.protocols"
      :error="selectedRuntimeError"
      @close="closeRuntimeDetails"
      @select-node="selectNode(selectedNode ?? nodes[0]!)"
    />
    <dialog ref="previewDialog" class="route-dialog ospf-preview-dialog" aria-labelledby="ospfPreviewDialogTitle" @cancel.prevent="closeOspfPreview">
      <div class="route-dialog-shell">
        <header class="route-dialog-head">
          <div><p class="eyebrow">GENERATED CONFIGURATION</p><h2 id="ospfPreviewDialogTitle">OSPF 配置预览</h2><span>{{ selectedNode?.name ?? "当前节点" }} · {{ previewValidated ? "已通过服务端预检" : "服务端生成草稿" }}</span></div>
          <button class="icon-button" type="button" title="关闭" aria-label="关闭 OSPF 配置预览" @click="closeOspfPreview">×</button>
        </header>
        <p v-if="previewError" role="alert" class="field-error">{{ previewError }}</p>
        <pre class="ospf-preview-fullscreen">{{ displayedConfigPreview }}</pre>
        <section v-if="Object.keys(previewDiffByNode).length" class="ospf-preview-diff-summary" aria-label="节点配置变更摘要">
          <h3>节点变更摘要</h3>
          <div v-for="node in nodes.filter((item) => previewDiffByNode[item.id])" :key="`preview-diff-${node.id}`" class="ospf-preview-diff-row">
            <strong>{{ node.name }}</strong>
            <span v-if="!previewDiffByNode[node.id]?.valid" class="field-error">预检失败：{{ previewDiffByNode[node.id]?.error }}</span>
            <span v-else-if="previewDiffByNode[node.id]?.changed">+{{ previewDiffByNode[node.id]?.added }} / −{{ previewDiffByNode[node.id]?.removed }} 行</span>
            <span v-else class="field-hint">无配置变化</span>
          </div>
        </section>
        <div v-if="previewValidated" class="dialog-actions ospf-preview-actions">
          <span class="field-hint">服务端已完成所有受影响节点的预检。</span>
          <button class="primary-button" type="button" @click="prepareApplyDialog">查看应用计划</button>
        </div>
      </div>
    </dialog>
    <OspfApplyDialog
      :open="applyDialogOpen"
      :domain-name="ospfDomainName"
      :nodes="applyNodes"
      :pending="ospfActionPending === 'save'"
      :error="applyDialogError"
      :completed="applyCompleted"
      @close="closeApplyDialog"
      @confirm="applyOspf"
      @retry="invalidatePreview(); closeApplyDialog(); saveOspf()"
    />
    <OspfRoutePathDialog
      v-if="pathStart"
      :initial-node-id="pathStart" :nodes="nodes" :positions="nodePosition" :links="topologyLinks"
      @close="pathStart = null"
    />
  </section>
</template>
