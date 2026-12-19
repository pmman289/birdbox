import type {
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

export function* protocolPolicyUses(inventory: ProtocolPolicyInventory): Generator<ProtocolPolicyUse> {
  for (const session of inventory.sessions ?? []) {
    const channels = Object.values(session.channels);
    yield policyUse(
      "sessions",
      { id: session.id, nodeId: session.nodeId, enabled: session.enabled, name: session.protocolName },
      channels.flatMap((channel) => [channel.importPolicy, channel.exportPolicy]),
      channels.map((channel) => channel.exportDefineId),
      [session.bgp?.raw, ...channels.map((channel) => channel.raw)],
    );
  }
  for (const item of inventory.staticProtocols ?? []) {
    yield policyUse(
      "statics",
      item,
      [item.importPolicy],
      [item.defineId],
      [
        item.raw,
        ...Object.values(item.routeFilters ?? {}).map((filter) => filter.custom),
        ...(item.routes ?? []).map((route) => route.filter?.custom),
      ],
    );
  }
  for (const item of inventory.sourcePolicies ?? []) {
    yield policyUse("sourcePolicies", item, [], item.internalDefineIds);
  }
  for (const item of inventory.pipeProtocols ?? []) {
    yield policyUse("pipes", item, [item.importPolicy, item.exportPolicy]);
  }
  for (const item of inventory.kernelProtocols ?? []) {
    const imports = item.importPolicies ? Object.values(item.importPolicies) : [item.importPolicy];
    const exports = item.exportPolicies
      ? Object.values(item.exportPolicies).flatMap((entry) => (entry.mode === "visual" ? [entry.policy] : []))
      : [item.exportPolicy];
    yield policyUse("kernels", item, [...imports, ...exports]);
  }
  // OSPF policies belong to an endpoint. Inactive node drafts can contain
  // obsolete IDs and are validated when the endpoint is enabled again.
  for (const domain of inventory.ospfDomains ?? []) {
    for (const config of domain.nodeConfigs) {
      if (config.enabled === false) continue;
      const versions = ["ospfv2", "ospfv3"] as const;
      const defines = versions.map((version) => {
        const policy = config.exportPolicies[version];
        return policy?.mode !== "custom" && policy?.formAction === "cidr" ? config.exportDefineIds[version] : null;
      });
      yield policyUse(
        "ospf",
        {
          id: domain.id,
          nodeId: config.nodeId,
          name: `${domain.name} (${config.nodeId})`,
          label: domain.name,
          enabled: true,
        },
        versions.flatMap((version) => [config.importPolicies[version], config.exportPolicies[version]]),
        defines,
      );
    }
  }
}
