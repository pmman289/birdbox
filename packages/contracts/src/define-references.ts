import type { Inventory, PolicyCollection, PolicyDefine, PolicyFunction, PolicyFilter } from "./inventory.js";
import { birdIdentifiers } from "./bird-source-identifiers.js";
import { policySource, protocolPolicyUses, type ProtocolKind, type PolicyUseLocation } from "./policy-uses.js";
import { resourceScopeContains, scopedNodeIds, type NodeScopedResource } from "./resource-scope.js";

export interface DefineReference {
  kind: PolicyCollection | ProtocolKind;
  id: string;
  label: string;
  nodeIds: string[] | null;
  via: string[];
  locations?: (PolicyUseLocation & { via: string[] })[];
}

type Policy = PolicyDefine | PolicyFunction | PolicyFilter;
interface Consumer {
  kind: DefineReference["kind"];
  id: string;
  name: string;
  label: string;
  scope: NodeScopedResource;
  order: number;
  location?: PolicyUseLocation;
}

function link(index: Map<string, Consumer[]>, key: string, consumer: Consumer): void {
  const matches = index.get(key);
  if (matches) matches.push(consumer);
  else index.set(key, [consumer]);
}

const collections = ["defines", "functions", "filters"] as const;

// Build once per inventory snapshot. A list of policies can share the same
// parsed sources without keeping a stale index after an edit.
export function indexPolicyReferences(inventory: Inventory) {
  const bySymbol = new Map<string, Consumer[]>();
  const byId = new Map<string, Consumer[]>();
  let order = 0;
  for (const kind of collections) {
    for (const resource of inventory[kind]) {
      const { id, name, label } = resource;
      const consumer = { kind, id, name, label: label ?? name, scope: resource, order: order++ };
      for (const symbol of birdIdentifiers(policySource(resource))) link(bySymbol, symbol, consumer);
    }
  }
  for (const use of protocolPolicyUses(inventory, true)) {
    const consumer = { ...use, order: order++ };
    for (const symbol of use.symbols) link(bySymbol, symbol, consumer);
    for (const kind of collections) {
      for (const id of use.ids[kind]) link(byId, `${kind}:${id}`, consumer);
    }
  }

  return (root: Policy, kind: PolicyCollection): DefineReference[] => {
    const key = `${kind}:${root.id}`;
    const result = new Map<string, { reference: DefineReference; order: number }>();
    // Breadth-first traversal keeps the shortest explanation and terminates
    // even for a cyclic draft. A resource is counted once across all channels.
    const queue = [{ key, name: root.name, scope: root as NodeScopedResource, via: [] as string[] }];
    for (const provider of queue) {
      const consumers = [
        ...(byId.get(provider.key) ?? []),
        ...(bySymbol.get(provider.name) ?? []).filter((item) => resourceScopeContains(provider.scope, item.scope)),
      ];
      for (const consumer of consumers) {
        const { kind, id, label } = consumer;
        const next = `${kind}:${id}`;
        if (next === key) continue;
        const existing = result.get(next);
        const nodes = scopedNodeIds(consumer.scope);
        const location = consumer.location && { ...consumer.location, via: provider.via };
        if (existing) {
          const positions = existing.reference.locations;
          if (location && positions && !positions.some(part => part.family === location.family
            && part.direction === location.direction && part.nodeId === location.nodeId)) positions.push(location);
          if (kind === "ospf" && nodes && existing.reference.nodeIds) {
            existing.reference.nodeIds = [...new Set([...existing.reference.nodeIds, ...nodes])];
          }
          continue;
        }
        const reference: DefineReference = { kind, id, label, nodeIds: nodes ? [...nodes] : null, via: provider.via };
        if (location) reference.locations = [location];
        result.set(next, { reference, order: consumer.order });
        if (kind === "defines" || kind === "functions" || kind === "filters") {
          queue.push({ key: next, name: consumer.name, scope: consumer.scope, via: [...provider.via, label] });
        }
      }
    }
    return [...result.values()].sort((a, b) => a.order - b.order).map((item) => item.reference);
  };
}

export function policyResourceReferences(
  inventory: Inventory,
  resource: Policy,
  kind: PolicyCollection,
): DefineReference[] {
  return indexPolicyReferences(inventory)(resource, kind);
}

export function defineReferences(inventory: Inventory, define: PolicyDefine): DefineReference[] {
  return policyResourceReferences(inventory, define, "defines");
}
