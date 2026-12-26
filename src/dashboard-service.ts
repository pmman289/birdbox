import type {
  ChangeEvent,
  DashboardResponse,
  InventoryHealth,
  NodeRuntime,
  NodeHealthResponse,
} from "../packages/contracts/src/api.js";
import { aggregateHealth, dashboardPeers, summarizeNodeHealth } from "../packages/contracts/src/dashboard-health.js";
import type { BgpSession, Inventory, ManagedNode, Peer } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { mapRuntimeNodes } from "./runtime-query.js";
import { NodeInspections } from "./node-inspections.js";
export { inspectNodeForDashboard } from "./node-inspections.js";
import {
  configForNode,
  nodePeers,
  nodePolicyResources,
  nodeRPKIResources,
  nodeSessions,
  nodeStaticProtocols,
  nodeSourcePolicies,
} from "./inventory-domain.js";

interface DashboardServiceOptions {
  getEvents(): ChangeEvent[];
  revisionOf(state: Inventory): number | null;
  inspections?: NodeInspections;
}

export interface DashboardReadOptions {
  selectedOnly?: boolean;
  signal?: AbortSignal;
}

export function summarizeInventoryHealth(state: Inventory, runtimes: NodeRuntime[]): InventoryHealth {
  const byNode = new Map<string, BgpSession[]>();
  for (const session of state.sessions) {
    const sessions = byNode.get(session.nodeId);
    if (sessions) sessions.push(session);
    else byNode.set(session.nodeId, [session]);
  }
  const runtimeByNode = new Map(runtimes.map(runtime => [runtime.nodeId, runtime]));
  return aggregateHealth(state.nodes.map(node =>
    summarizeNodeHealth(node, byNode.get(node.id) ?? [], runtimeByNode.get(node.id))));
}

export function chooseEbgpSelection(
  state: Inventory,
  requestedNodeId: string | null,
  requestedPeerId: string | null,
): { node: ManagedNode | null; peer: Peer | null; peers: Peer[] } {
  const node = state.nodes.find((item) => item.id === requestedNodeId) ?? state.nodes[0];
  if (!node) return { node: null, peer: null, peers: [] };
  const internalPeers = new Set(nodeSessions(state, node.id)
    .filter(session => session.sessionType === "ibgp").map(session => session.peerId));
  const peers = nodePeers(state, node.id).filter(peer =>
    peer.managedBy?.kind !== "ibgp-domain" && !internalPeers.has(peer.id));
  const peer = peers.find((item) => item.id === requestedPeerId) ?? peers[0] ?? null;
  return { node, peer, peers };
}

export class DashboardService {
  readonly #options: DashboardServiceOptions;
  readonly #inspections: NodeInspections;

  constructor(options: DashboardServiceOptions) {
    this.#options = options;
    this.#inspections = options.inspections ?? new NodeInspections();
  }

  async health(state: Inventory, exclude: string | null, signal?: AbortSignal): Promise<NodeHealthResponse> {
    const nodes = state.nodes.filter(node => node.id !== exclude);
    const revision = this.#options.revisionOf(state);
    const runtimes = await mapRuntimeNodes(nodes, signal, (node, batch) => this.#inspections.read(node, revision, batch));
    const health = summarizeInventoryHealth({ ...state, nodes }, runtimes);
    return { inventoryRevision: revision, nodeStatuses: health.nodeStatuses ?? [] };
  }

  async load(
    state: Inventory,
    requestedNodeId: string | null,
    requestedPeerId: string | null,
    options: DashboardReadOptions = {},
  ): Promise<DashboardResponse> {
    const revision = this.#options.revisionOf(state);
    const selection = chooseEbgpSelection(state, requestedNodeId, requestedPeerId);
    if (!selection.node) {
      return {
        inventory: state,
        inventoryRevision: revision,
        selection: { nodeId: null, peerId: null },
        node: null,
        peers: [],
        cidrDefines: { ipv4: [], ipv6: [] },
        defines: [],
        functions: [],
        filters: [],
        rpki: [],
        staticProtocols: [],
        directProtocols: [],
        kernelProtocols: [],
        pipeProtocols: [],
        sourcePolicies: [],
        selectedPeer: null,
        runtime: {
          nodeId: null,
          reachable: false,
          bird2: false,
          version: null,
          protocols: [],
          error: "尚未添加受管节点",
        },
        health: summarizeInventoryHealth(state, []),
        established: false,
        config: "",
        events: this.#options.getEvents(),
      };
    }
    const selectedNode = selection.node;
    const selectedOnly = options.selectedOnly && state.nodes.length > 1;
    // Always start the requested node in the first batch, even near the end
    // of a large inventory. Aggregate results in inventory order afterwards.
    const nodes = selectedOnly ? [selectedNode] : [selectedNode, ...state.nodes.filter(item => item !== selectedNode)];
    const runtimes = await mapRuntimeNodes(nodes, options.signal,
      (node, signal) => this.#inspections.read(node, revision, signal));
    const runtime = runtimes[0]!;
    const peerState = dashboardPeers(selection.peers, nodeSessions(state, selectedNode.id), runtime, selection.peer?.id ?? null);
    const defines = nodePolicyResources(state, "defines", selectedNode.id, true);
    return {
      inventory: state,
      inventoryRevision: revision,
      selection: { nodeId: selectedNode.id, peerId: peerState.selectedPeer?.id ?? null },
      node: selectedNode,
      ...peerState,
      cidrDefines: {
        ipv4: defines.filter((item) => item.type === "cidr4"),
        ipv6: defines.filter((item) => item.type === "cidr6"),
      },
      defines,
      functions: nodePolicyResources(state, "functions", selectedNode.id, true),
      filters: nodePolicyResources(state, "filters", selectedNode.id, true),
      rpki: nodeRPKIResources(state, selectedNode.id, true),
      staticProtocols: nodeStaticProtocols(state, selectedNode.id, true),
      directProtocols: state.directProtocols.filter((item) => item.nodeId === selectedNode.id && item.enabled),
      kernelProtocols: state.kernelProtocols.filter((item) => resourceAppliesToNode(item, selectedNode.id) && item.enabled),
      pipeProtocols: state.pipeProtocols.filter((item) => resourceAppliesToNode(item, selectedNode.id)),
      sourcePolicies: nodeSourcePolicies(state, selectedNode.id, true),
      runtime,
      ...(selectedOnly ? { healthScope: "selected" as const } : {}),
      health: summarizeInventoryHealth(selectedOnly ? { ...state, nodes } : state, runtimes),
      config: configForNode(state, selectedNode),
      events: this.#options.getEvents(),
    };
  }
}
