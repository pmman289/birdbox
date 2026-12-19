import type {
  ChangeEvent,
  DashboardResponse,
  InventoryHealth,
  NodeRuntime,
} from "../packages/contracts/src/api.js";
import { aggregateHealth, dashboardPeers, summarizeNodeHealth } from "../packages/contracts/src/dashboard-health.js";
import type { BgpSession, Inventory, ManagedNode, Peer } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { timedRead } from "./runtime-query.js";
import { inspectNode } from "./bird.js";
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
}

// Dashboard health is best-effort. A single offline/black-holed node must not
// hold the whole controller request open (or reject the dashboard altogether).
// Keep the timeout below the HTTP read timeout and convert failures into the
// same runtime shape used by the normal inspector.
const DASHBOARD_NODE_INSPECT_TIMEOUT_MS = 5_000;

export async function inspectNodeForDashboard(node: ManagedNode): Promise<NodeRuntime> {
  try {
    return await timedRead(DASHBOARD_NODE_INSPECT_TIMEOUT_MS, signal => inspectNode(node, DASHBOARD_NODE_INSPECT_TIMEOUT_MS, signal));
  } catch (error) {
    return {
      nodeId: node.id,
      reachable: false,
      bird2: false,
      version: null,
      protocols: [],
      error: error instanceof Error ? error.message.slice(0, 500) : "节点状态检查失败",
      raw: "",
    };
  }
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
  readonly #inspections = new Map<string, Promise<NodeRuntime>>();

  constructor(options: DashboardServiceOptions) {
    this.#options = options;
  }

  // Share concurrent reads of a single revision, never a completed or pre-commit result.
  #inspect(node: ManagedNode, revision: number | null): Promise<NodeRuntime> {
    if (revision === null) return inspectNodeForDashboard(node);
    const key = `${revision}:${node.id}`;
    const pending = this.#inspections.get(key);
    if (pending) return pending;
    const result = inspectNodeForDashboard(node).finally(() => this.#inspections.delete(key));
    this.#inspections.set(key, result);
    return result;
  }

  async load(
    state: Inventory,
    requestedNodeId: string | null,
    requestedPeerId: string | null,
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
    const runtimes = await Promise.all(state.nodes.map(node => this.#inspect(node, revision)));
    const runtime = runtimes[state.nodes.indexOf(selectedNode)]!;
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
      health: summarizeInventoryHealth(state, runtimes),
      config: configForNode(state, selectedNode),
      events: this.#options.getEvents(),
    };
  }
}
