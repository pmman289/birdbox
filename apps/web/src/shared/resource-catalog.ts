import type { Inventory } from "@birdbox/contracts/inventory";
import type { ResourceWorkspaceTarget } from "./events";

// This directory is built from the current, authorized dashboard only.
// A resource ID in a saved location never authorizes fetching that ID.
export function resourceCatalog(inventory: Inventory) {
  return {
    nodes: inventory.nodes,
    peers: inventory.peers.filter(peer => !peer.managedBy),
    defines: inventory.defines ?? [],
    statics: inventory.staticProtocols ?? [],
    directs: inventory.directProtocols ?? [],
    kernels: inventory.kernelProtocols ?? [],
    pipes: inventory.pipeProtocols ?? [],
    functions: inventory.functions ?? [],
    filters: inventory.filters ?? [],
    rpki: inventory.rpki ?? [],
    sourcePolicies: inventory.sourcePolicies ?? [],
  } satisfies Record<ResourceWorkspaceTarget, readonly { id: string }[]>;
}
