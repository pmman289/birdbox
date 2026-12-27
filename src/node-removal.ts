import type { Inventory, ManagedNode, OspfDomain, OspfVirtualLink } from "../packages/contracts/src/inventory.js";
import { validateInventory } from "./bird.js";
import { fail } from "./errors.js";
import { nodePeers, nodeSessions, ownedNodePolicyResources } from "./inventory-domain.js";

function removeNodeFromMultiScope<Resource extends { nodeIds: string[] | null }>(
  resources: readonly Resource[],
  nodeId: string,
): Resource[] {
  return resources.flatMap((resource) => {
    if (resource.nodeIds === null || !resource.nodeIds.includes(nodeId)) return [resource];
    const nodeIds = resource.nodeIds.filter((item) => item !== nodeId);
    return nodeIds.length ? [{ ...resource, nodeIds }] : [];
  });
}

/** Normal cleanup only removes a node after its dependent resources are detached. */
export function removeNode(current: Inventory, targetNode: ManagedNode): Inventory {
  if (current.birdExtensions?.some(item => item.nodeId === targetNode.id)) {
    fail(409, "请先在 BIRD 运维中移除该节点的原生配置");
  }
  if (current.ibgpDomains.some((domain) => domain.members.some((member) => member.nodeId === targetNode.id))) {
    fail(409, "请先从 iBGP 域中移除该节点或删除对应域");
  }
  if (current.ospfDomains.some((domain) =>
    domain.nodeConfigs.some((config) => config.nodeId === targetNode.id)
    || domain.links.some((link) => link.fromNodeId === targetNode.id || link.toNodeId === targetNode.id),
  )) {
    fail(409, "请先从 OSPF 域中移除该节点或删除对应域");
  }
  if (
    nodePeers(current, targetNode.id).length
    || ownedNodePolicyResources(current, targetNode.id).filter((resource) => !("peerTable" in resource)).length
    || nodeSessions(current, targetNode.id).length
  ) {
    fail(409, "请先删除该节点的会话、Peer 和节点级资源");
  }
  return validateInventory({
    ...current,
    nodes: current.nodes.filter((item) => item.id !== targetNode.id),
    pipeProtocols: removeNodeFromMultiScope(current.pipeProtocols, targetNode.id),
  });
}

export function detachOspfMember(domain: OspfDomain, node: ManagedNode): OspfDomain {
  const member = domain.nodeConfigs.find(config => config.nodeId === node.id);
  if (!member) return domain;
  // Router IDs are local to a domain. Structured records project the same
  // membership and virtual links through members/areas on the next read.
  const routerId = member.routerId ?? node.routerId;
  const keepLink = (link: OspfVirtualLink) => link.nodeId !== node.id && link.id !== routerId;
  return {
    ...domain,
    nodeConfigs: domain.nodeConfigs.filter(config => config.nodeId !== node.id).map(config => ({
      ...config, virtualLinks: (config.virtualLinks ?? []).filter(keepLink),
    })),
    ...(domain.members && { members: domain.members.filter(item => item.nodeId !== node.id) }),
    ...(domain.areas && { areas: domain.areas.map(area => ({ ...area, virtualLinks: area.virtualLinks.filter(keepLink) })) }),
    links: domain.links.filter(link => link.fromNodeId !== node.id && link.toNodeId !== node.id),
    layout: Object.fromEntries(Object.entries(domain.layout).filter(([id]) => id !== node.id)),
  };
}

/** Offline recovery detaches both ends of managed adjacencies in a single inventory write. */
export function forgetNode(current: Inventory, targetNode: ManagedNode): Inventory {
  const ibgpDomains = current.ibgpDomains.map((domain) => {
    const members = domain.members.filter((member) => member.nodeId !== targetNode.id);
    const adjacencies = domain.adjacencies.filter((adjacency) =>
      adjacency.leftNodeId !== targetNode.id && adjacency.rightNodeId !== targetNode.id,
    );
    return {
      ...domain,
      members,
      adjacencies,
      layout: Object.fromEntries(Object.entries(domain.layout).filter(([id]) => id !== targetNode.id)),
    };
  });
  const validManagedAdjacencies = new Set(
    ibgpDomains.flatMap((domain) => domain.adjacencies.map((adjacency) => `${domain.id}:${adjacency.id}`)),
  );
  const isDetachedManagedResource = (resource: { nodeId?: string; managedBy?: { domainId: string; adjacencyId: string } }) =>
    resource.nodeId === targetNode.id
    || (resource.managedBy !== undefined && !validManagedAdjacencies.has(`${resource.managedBy.domainId}:${resource.managedBy.adjacencyId}`));
  return validateInventory({
    ...current,
    nodes: current.nodes.filter((item) => item.id !== targetNode.id),
    birdExtensions: current.birdExtensions?.filter(item => item.nodeId !== targetNode.id),
    peers: current.peers.filter((item) => !isDetachedManagedResource(item)),
    sessions: current.sessions.filter((item) => !isDetachedManagedResource(item)),
    defines: removeNodeFromMultiScope(current.defines, targetNode.id),
    functions: removeNodeFromMultiScope(current.functions, targetNode.id),
    filters: removeNodeFromMultiScope(current.filters, targetNode.id),
    rpki: removeNodeFromMultiScope(current.rpki, targetNode.id),
    sourcePolicies: removeNodeFromMultiScope(current.sourcePolicies, targetNode.id),
    staticProtocols: current.staticProtocols.filter((item) => item.nodeId !== targetNode.id),
    directProtocols: current.directProtocols.filter((item) => item.nodeId !== targetNode.id),
    kernelProtocols: removeNodeFromMultiScope(current.kernelProtocols, targetNode.id),
    pipeProtocols: removeNodeFromMultiScope(current.pipeProtocols, targetNode.id),
    ibgpDomains,
    ospfDomains: current.ospfDomains.map(domain => detachOspfMember(domain, targetNode)),
    ospfLayout: Object.fromEntries(Object.entries(current.ospfLayout).filter(([id]) => id !== targetNode.id)),
  });
}
