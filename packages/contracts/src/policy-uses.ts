import type {
  AddressFamily,
  ChannelPolicy,
  Inventory,
  PolicyCollection,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
} from "./inventory.js";
import { birdIdentifierList } from "./bird-source-identifiers.js";
import type { NodeScopedResource } from "./resource-scope.js";

export type ProtocolPolicyInventory = Pick<
  Inventory,
  "sessions" | "staticProtocols" | "sourcePolicies" | "pipeProtocols" | "kernelProtocols" | "ospfDomains"
>;
export type ProtocolKind = "sessions" | "statics" | "sourcePolicies" | "pipes" | "kernels" | "ospf";

export function policySource(resource: PolicyDefine | PolicyFunction | PolicyFilter): string | null {
  if ("source" in resource) return resource.source;
  return resource.type === "expression" ? resource.value : null;
}

export interface ProtocolPolicyUse {
  kind: ProtocolKind;
  id: string;
  label: string;
  name: string;
  scope: NodeScopedResource;
  location?: PolicyUseLocation;
  enabled: boolean;
  ids: Record<PolicyCollection, string[]>;
  symbols: Set<string>;
}

type Resource = NodeScopedResource & { id: string; enabled: boolean; label?: string; name?: string };

// IDs survive a rename. Symbols written in a BIRD block have to be updated
// before the declaration is renamed. Keep both forms distinct for every caller.
function policyUse(
  kind: ProtocolKind,
  resource: Resource,
  policies: (ChannelPolicy | undefined)[],
  defines: (string | null)[] = [],
  sources: (string | null | undefined)[] = [],
): ProtocolPolicyUse {
  const ids: ProtocolPolicyUse["ids"] = {
    defines: defines.filter((id): id is string => Boolean(id)),
    functions: [],
    filters: [],
  };
  for (const policy of policies) {
    if (policy?.mode === "custom") {
      if (policy.filterId) ids.filters.push(policy.filterId);
      else sources.push(policy.inlineFilterSource);
    } else if (policy?.mode === "combined") {
      for (const step of policy.steps) if (step.type === "function") ids.functions.push(step.functionId);
    }
  }
  const symbols = new Set<string>();
  for (const source of sources)
    if (source) {
      for (const symbol of birdIdentifierList(source)) symbols.add(symbol);
    }
  const { id, name, label, enabled } = resource;
  return { kind, id, name: name ?? label ?? id, label: label ?? name ?? id, scope: resource, enabled, ids, symbols };
}

export interface PolicyUseLocation {
  nodeId?: string;
  family?: AddressFamily;
  direction: "import" | "export" | "routes" | "internal" | "raw";
}

interface Part extends PolicyUseLocation {
  policy?: ChannelPolicy;
  defines?: (string | null)[];
  sources?: (string | null | undefined)[];
}

// Existing validators need a single set of IDs and symbols per protocol.
// The reference index keeps each position to explain direct and indirect uses.
function* collect(kind: ProtocolKind, resource: Resource, parts: Part[], byLocation: boolean) {
  if (!byLocation) {
    yield policyUse(kind, resource, parts.map(part => part.policy),
      parts.flatMap(part => part.defines ?? []), parts.flatMap(part => part.sources ?? []));
    return;
  }
  for (const { policy, defines, sources, ...location } of parts) {
    const use = policyUse(kind, resource, [policy], defines, sources);
    if (!use.symbols.size && !Object.values(use.ids).some(ids => ids.length)) continue;
    if ("nodeId" in resource && resource.nodeId) location.nodeId = resource.nodeId;
    yield { ...use, location };
  }
}

const families = ["ipv4", "ipv6"] as const;

export function* protocolPolicyUses(inventory: ProtocolPolicyInventory, byLocation = false): Generator<ProtocolPolicyUse> {
  for (const session of inventory.sessions ?? []) {
    const parts: Part[] = [{ direction: "raw", sources: [session.bgp?.raw] }];
    for (const family of families) {
      const channel = session.channels[family];
      if (channel) parts.push(
        { family, direction: "import", policy: channel.importPolicy },
        { family, direction: "export", policy: channel.exportPolicy, defines: [channel.exportDefineId] },
        { family, direction: "raw", sources: [channel.raw] },
      );
    }
    yield* collect("sessions", { id: session.id, nodeId: session.nodeId, enabled: session.enabled, name: session.protocolName }, parts, byLocation);
  }
  for (const item of inventory.staticProtocols ?? []) {
    const { family } = item;
    yield* collect("statics", item, [
      { family, direction: "import", policy: item.importPolicy },
      { family, direction: "routes", defines: [item.defineId], sources: [
        ...Object.values(item.routeFilters ?? {}).map(filter => filter.custom),
        ...(item.routes ?? []).map(route => route.filter?.custom),
      ] },
      { family, direction: "raw", sources: [item.raw] },
    ], byLocation);
  }
  for (const item of inventory.sourcePolicies ?? []) {
    yield* collect("sourcePolicies", item, [{ direction: "internal", defines: item.internalDefineIds }], byLocation);
  }
  for (const item of inventory.pipeProtocols ?? []) {
    yield* collect("pipes", item, [
      { family: item.family, direction: "import", policy: item.importPolicy },
      { family: item.family, direction: "export", policy: item.exportPolicy },
    ], byLocation);
  }
  for (const item of inventory.kernelProtocols ?? []) {
    const parts: Part[] = [];
    if (item.importPolicies) {
      for (const family of families) parts.push({ family, direction: "import", policy: item.importPolicies[family] });
    } else parts.push({ direction: "import", policy: item.importPolicy });
    if (item.exportPolicies) {
      for (const family of families) {
        const entry = item.exportPolicies[family];
        if (entry?.mode === "visual") parts.push({ family, direction: "export", policy: entry.policy });
      }
    } else parts.push({ direction: "export", policy: item.exportPolicy });
    yield* collect("kernels", item, parts, byLocation);
  }
  // Inactive OSPF drafts can contain obsolete IDs and are validated when
  // their endpoint is enabled again.
  for (const domain of inventory.ospfDomains ?? []) {
    for (const config of domain.nodeConfigs) {
      if (config.enabled === false) continue;
      const parts: Part[] = [];
      for (const version of ["ospfv2", "ospfv3"] as const) {
        const family = version === "ospfv2" ? "ipv4" : "ipv6";
        const policy = config.exportPolicies[version];
        const define = policy?.mode !== "custom" && policy?.formAction === "cidr" ? config.exportDefineIds[version] : null;
        parts.push({ family, direction: "import", policy: config.importPolicies[version] },
          { family, direction: "export", policy, defines: [define] });
      }
      yield* collect("ospf", {
        id: domain.id, nodeId: config.nodeId, name: `${domain.name} (${config.nodeId})`, label: domain.name, enabled: true,
      }, parts, byLocation);
    }
  }
}
