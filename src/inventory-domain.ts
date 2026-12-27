import type {
  BgpSession,
  Inventory,
  ManagedNode,
  Peer,
  PolicyCollection,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
  RpkiSource,
  SourcePolicyEgress,
  StaticProtocol,
  DirectProtocol,
  KernelProtocol,
  PipeProtocol,
} from "../packages/contracts/src/inventory.js";
import {
  resourceAppliesToNode,
  resourceExplicitlyScopesNode,
  scopedNodeIds,
  type NodeScopedResource,
} from "../packages/contracts/src/resource-scope.js";
import {
  birdSourceReferencesSymbol,
  locateStaticRouteDiagnostic,
  normalizeDefine,
  normalizePolicyFilter,
  normalizePolicyFunction,
  renderBirdConfig,
} from "./bird.js";
import { policySource, protocolPolicyUses } from "../packages/contracts/src/policy-uses.js";
import { renderNodeConfig, renderNodeBundle, type NodeRenderInputs } from "./bird-render.js";
import { fail } from "./errors.js";

export type PolicyResource = PolicyDefine | PolicyFunction | PolicyFilter;

/** Replace an existing declaration in place. Rendering and previews both
 * depend on list order, even when the only edit is to a display label. */
export function putResource<T extends { id: string }>(items: T[], resource: T): void {
  const index = items.findIndex(item => item.id === resource.id);
  if (index < 0) items.push(resource);
  else items[index] = resource;
}

export function findNode(state: Inventory, nodeId: string): ManagedNode {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node) fail(404, "受管节点不存在");
  return node;
}

export function findPeer(state: Inventory, peerId: string): Peer {
  const peer = state.peers.find((item) => item.id === peerId);
  if (!peer) fail(404, "远端 Peer 不存在");
  return peer;
}

export function policyResources(state: Inventory, collection: PolicyCollection): PolicyResource[] {
  if (collection === "functions") return state.functions;
  if (collection === "filters") return state.filters;
  return state.defines;
}

export function findPolicyResource(
  state: Inventory,
  collection: PolicyCollection,
  resourceId: string,
): PolicyResource {
  const resource = policyResources(state, collection).find((item) => item.id === resourceId);
  if (!resource) {
    fail(404, collection === "functions"
      ? "Function 不存在"
      : collection === "filters" ? "Filter 不存在" : "Define 不存在");
  }
  return resource;
}

export function normalizePolicyResource(collection: PolicyCollection, input: unknown): PolicyResource {
  if (collection === "functions") return normalizePolicyFunction(input);
  if (collection === "filters") return normalizePolicyFilter(input);
  return normalizeDefine(input);
}

export function nodePeers(state: Inventory, nodeId: string): Peer[] {
  return state.peers.filter((item) => item.nodeId === nodeId);
}

export function nodeSessions(state: Inventory, nodeId: string): BgpSession[] {
  return state.sessions.filter((item) => item.nodeId === nodeId);
}

export function nodePolicyResources<Collection extends PolicyCollection>(
  state: Inventory,
  collection: Collection,
  nodeId: string,
  enabledOnly = false,
): Inventory[Collection] {
  return state[collection].filter((item) =>
    resourceAppliesToNode(item, nodeId) && (!enabledOnly || item.enabled),
  ) as Inventory[Collection];
}

export function nodeRPKIResources(state: Inventory, nodeId: string, enabledOnly = false): RpkiSource[] {
  return state.rpki.filter((item) =>
    resourceAppliesToNode(item, nodeId) && (!enabledOnly || item.enabled),
  );
}

export function nodeStaticProtocols(state: Inventory, nodeId: string, enabledOnly = false): StaticProtocol[] {
  return state.staticProtocols.filter((item) => item.nodeId === nodeId && (!enabledOnly || item.enabled));
}

export function nodeSourcePolicies(state: Inventory, nodeId: string, enabledOnly = false): SourcePolicyEgress[] {
  return state.sourcePolicies.filter((item) =>
    resourceAppliesToNode(item, nodeId) && (!enabledOnly || item.enabled),
  );
}

export function ownedNodePolicyResources(
  state: Inventory,
  nodeId: string,
): Array<PolicyResource | RpkiSource | SourcePolicyEgress | StaticProtocol | DirectProtocol | KernelProtocol | PipeProtocol> {
  return [
    ...state.defines.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
    ...state.functions.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
    ...state.filters.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
    ...state.rpki.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
    ...state.sourcePolicies.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
    ...state.staticProtocols.filter((item) => item.nodeId === nodeId),
    ...state.directProtocols.filter((item) => item.nodeId === nodeId),
    ...state.kernelProtocols.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
    ...state.pipeProtocols.filter((item) => resourceExplicitlyScopesNode(item, nodeId)),
  ];
}

export function resourceReferencesSymbol(
  state: Inventory,
  symbol: string,
  excludedId: string | null = null,
  provider?: NodeScopedResource,
): boolean {
  // BIRD symbols live in a node's configuration, not in the whole inventory.
  // A same-named declaration on another node has independent consumers.
  const overlaps = (consumer: NodeScopedResource): boolean => {
    if (!provider) return true;
    const providerIds = scopedNodeIds(provider), consumerIds = scopedNodeIds(consumer);
    return providerIds === null || consumerIds === null || providerIds.some(id => consumerIds.includes(id));
  };
  for (const resource of [...state.defines, ...state.functions, ...state.filters]) {
    if (resource.id !== excludedId && overlaps(resource) && birdSourceReferencesSymbol(policySource(resource), symbol)) return true;
  }
  for (const extension of state.birdExtensions ?? []) {
    if (overlaps(extension) && birdSourceReferencesSymbol(
      [extension.preamble, extension.bfdBody, extension.epilogue].join("\n"), symbol,
    )) return true;
  }
  for (const use of protocolPolicyUses(state)) {
    if (use.symbols.has(symbol) && overlaps(use.scope)) return true;
  }
  return false;
}

function nodeRenderInputs(state: Inventory, node: ManagedNode): NodeRenderInputs {
  return {
    node,
    extension: state.birdExtensions?.find(item => item.nodeId === node.id),
    peers: nodePeers(state, node.id),
    sessions: nodeSessions(state, node.id),
    functions: nodePolicyResources(state, "functions", node.id),
    filters: nodePolicyResources(state, "filters", node.id),
    defines: nodePolicyResources(state, "defines", node.id),
    rpki: nodeRPKIResources(state, node.id),
    staticProtocols: nodeStaticProtocols(state, node.id),
    sourcePolicies: nodeSourcePolicies(state, node.id),
    ospfDomains: state.ospfDomains,
    directProtocols: state.directProtocols.filter(item => item.nodeId === node.id),
    kernelProtocols: state.kernelProtocols.filter(item => resourceAppliesToNode(item, node.id)),
    pipeProtocols: state.pipeProtocols.filter(item => resourceAppliesToNode(item, node.id)),
  };
}

export function configForNode(state: Inventory, node: ManagedNode): string {
  return renderNodeConfig(nodeRenderInputs(state, node));
}

export function configBundleForNode(state: Inventory, node: ManagedNode) {
  return renderNodeBundle(nodeRenderInputs(state, node));
}

/** A clean include uses the same header as a node without assigned resources. */
export function emptyConfigForNode(node: ManagedNode) {
  return { main: renderBirdConfig(node, [], [], [], [], [], [], []), resources: [], removedResources: [] };
}

export function staticValidationError(config: string, diagnostic: unknown, fallback: string): string {
  const detail = String(diagnostic ?? "").trim();
  const source = locateStaticRouteDiagnostic(config, detail);
  if (!source) return detail || fallback;
  const section = source.section === "custom"
    ? "自定义 per-route 源码"
    : source.section === "operation"
      ? `快捷操作 ${(source.operationIndex ?? 0) + 1}`
      : "路由定义";
  return `Static CIDR ${source.prefix} ${section}的 BIRD 语法检查失败：${detail || fallback}`;
}
