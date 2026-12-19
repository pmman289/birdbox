import type { OspfDomain, OspfInterfaceOptions, OspfProtocolOptions } from "@birdbox/contracts/inventory";
import { domainLink, editorLink } from "./domain-draft";

export function defaultProtocolOptions(): OspfProtocolOptions {
  return {
    rfc1583compat: false,
    rfc5838: true,
    instanceId: null,
    stubRouter: false,
    tick: null,
    ecmp: null,
    ecmpLimit: null,
    mergeExternal: false,
    gracefulRestartMode: "aware",
    gracefulRestartTime: null,
  };
}

export function emptyInterfaceOptions(): OspfInterfaceOptions {
  return { type: "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [], passwordOptions: {} };
}

function endpointOptions(options?: OspfInterfaceOptions): OspfInterfaceOptions {
  return { ...emptyInterfaceOptions(), ...options, passwordOptions: options?.passwordOptions ?? {} };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return Object.fromEntries(entries.map(([key, item]) => [key, canonical(item)]));
}

/** Compare the same editable fields for the rich server model and the flat
 * draft. Layout, derived endpoints and revision metadata are saved separately.
 * Opening a field may materialize defaults without changing the routing. */
export function domainSignature(domain: Pick<OspfDomain, "id" | "name" | "nodeConfigs" | "links">): string {
  const areasByNode = new Map<string, Set<string>>();
  const links = domain.links.map(raw => {
    const { options, localOptions, remoteOptions, ...link } = domainLink(editorLink(raw));
    for (const id of [link.fromNodeId, link.toNodeId]) {
      let areas = areasByNode.get(id);
      if (!areas) {
        areas = new Set();
        areasByNode.set(id, areas);
      }
      areas.add(link.area);
    }
    return {
      ...link,
      localOptions: endpointOptions(localOptions ?? options),
      remoteOptions: endpointOptions(remoteOptions ?? options),
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
  const nodeConfigs = domain.nodeConfigs.map(config => {
    const areaOptions = { ...config.areaOptions };
    for (const area of areasByNode.get(config.nodeId) ?? []) areaOptions[area] ??= {};
    return {
      ...config,
      bfd: config.bfd === true,
      gracefulRestart: config.gracefulRestart === true,
      redistributeStatic: config.redistributeStatic === true,
      protocolOptions: { ...defaultProtocolOptions(), ...config.protocolOptions },
      areaOptions,
      virtualLinks: (config.virtualLinks ?? []).map(link => ({ ...link, passwordOptions: link.passwordOptions ?? {} })),
    };
  }).sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  return JSON.stringify(canonical({ id: domain.id, name: domain.name, nodeConfigs, links }));
}
