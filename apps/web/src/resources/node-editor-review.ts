import type { DashboardResponse, NodeMutationRequest, PeerMutationRequest } from "@birdbox/contracts/api";
import type { Inventory, ManagedNode, Peer } from "@birdbox/contracts/inventory";

export interface AgentTarget {
  id: string;
  submitted: NodeMutationRequest;
  revision: number | null;
  operation: "create" | "promote";
}

/** Mirror the controller's migration of a legacy SSH instance: its running
 * generated file becomes the main config, with a prepared sibling Include. */
export function promotionTarget(previous: ManagedNode, revision: number): AgentTarget {
  const legacy = previous.deploymentMode === "legacy";
  return {
    id: previous.id, revision, operation: "promote",
    submitted: {
      ...previous, transport: "agent", deploymentMode: "include",
      sshHost: null, sshPort: null, sshUser: null, sshIdentity: "default",
      mainConfigPath: legacy ? previous.generatedConfigPath : previous.mainConfigPath,
      generatedConfigPath: legacy ? previous.generatedConfigPath + ".agent.conf" : previous.generatedConfigPath,
    },
  };
}

/** A link, label or router ID does not identify a newly installed Agent.
 * Compare the reserved ID and the fields the operator actually reviewed.
 * The server normalizes the SSH identity of an Agent, so omit SSH fields. */
export function checkAgentTarget(attempt: AgentTarget, snapshot: Pick<DashboardResponse, "inventory" | "inventoryRevision">) {
  const { id, submitted, revision } = attempt;
  if (!id || snapshot.inventoryRevision == null || !Number.isSafeInteger(snapshot.inventoryRevision)
    || snapshot.inventoryRevision < (revision ?? 0)) {
    return "unconfirmed";
  }
  const matches = snapshot.inventory.nodes.filter(item => item.id === id);
  const saved = matches[0];
  if (attempt.operation === "promote" && matches.length === 1 && saved?.transport === "ssh") return "ssh";
  if (snapshot.inventoryRevision === revision) return "unconfirmed";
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
