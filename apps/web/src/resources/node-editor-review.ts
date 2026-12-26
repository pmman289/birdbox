import type { DashboardResponse, NodeMutationRequest, PeerMutationRequest } from "@birdbox/contracts/api";
import type { Inventory, Peer } from "@birdbox/contracts/inventory";

export interface AgentCreation {
  id: string;
  submitted: NodeMutationRequest;
  revision: number | null;
}

/** A link, label or router ID does not identify a newly installed Agent.
 * Compare the reserved ID and the fields the operator actually reviewed.
 * The server normalizes the SSH identity of an Agent, so omit SSH fields. */
export function checkAgentCreation(attempt: AgentCreation, snapshot: DashboardResponse) {
  const { id, submitted, revision } = attempt;
  if (!id || snapshot.inventoryRevision == null || !Number.isSafeInteger(snapshot.inventoryRevision)
    || snapshot.inventoryRevision <= (revision ?? -1)) {
    return "unconfirmed";
  }
  const matches = snapshot.inventory.nodes.filter(item => item.id === id);
  const saved = matches[0];
  if (!saved) return "missing";
  if (matches.length !== 1 || saved.transport !== "agent" || submitted.transport !== "agent"
    || saved.deploymentMode !== "include" || submitted.deploymentMode !== "include"
    || saved.name !== submitted.name || saved.routerId !== submitted.routerId
    || saved.igpAddress !== submitted.igpAddress || saved.listenPort !== submitted.listenPort
    || saved.mainConfigPath !== submitted.mainConfigPath || saved.generatedConfigPath !== submitted.generatedConfigPath
    || saved.socketPath !== submitted.socketPath) return "different";
  return "confirmed";
}

type PeerEndpoint = Pick<Peer, "address" | "asn" | "port">;

function endpoint(peer: PeerEndpoint): PeerEndpoint {
  return { address: peer.address, asn: peer.asn, port: peer.port };
}

/** Name-only changes and Peers without sessions do not change an adjacency. */
export function peerDeploymentImpact(inventory: Inventory, peer: Peer, draft: PeerMutationRequest) {
  if (peer.address === draft.address && peer.asn === draft.asn && peer.port === draft.port) return null;
  const session = inventory.sessions.find(item => item.peerId === peer.id && item.nodeId === peer.nodeId);
  if (!session) return null;
  const node = inventory.nodes.find(item => item.id === peer.nodeId);
  return {
    nodeId: peer.nodeId, nodeName: node?.name ?? peer.nodeId,
    peerId: peer.id, peerName: peer.name, enabled: session.enabled, protocolName: session.protocolName,
    before: endpoint(peer), after: endpoint(draft),
  };
}
