import type { OspfDomain, OspfNodeConfig } from "@birdbox/contracts/inventory";
import type { PathNode } from "./route-path";
import { editorLink, type EditorLink } from "./domain-draft";

/** Trace actual routes using applied interfaces only. Layout can change
 * independently of these endpoints and is deliberately not consulted. */
export function activeTopology(domain: OspfDomain | undefined, available: readonly PathNode[]) {
  const members = new Map(domain?.nodeConfigs.map(config => [config.nodeId, config]));
  const nodes = available.filter(node => members.get(node.id)?.enabled);
  const eligible = new Set(nodes.map(node => node.id));
  const links = (domain?.links ?? []).map(editorLink).filter(link => eligible.has(link.from) && eligible.has(link.to));
  return { nodes, links, members };
}

export function absentMembers(
  configs: Record<string, OspfNodeConfig>, links: readonly EditorLink[], managed: ReadonlySet<string> | undefined,
) {
  const ids = new Set<string>();
  if (managed) {
    for (const id of Object.keys(configs)) if (!managed.has(id)) ids.add(id);
    for (const { from, to } of links) {
      if (!managed.has(from)) ids.add(from);
      if (!managed.has(to)) ids.add(to);
    }
  }
  const affected = links.filter(link => ids.has(link.from) || ids.has(link.to));
  return { ids, links: affected };
}

export function removeAbsentMembers(
  configs: Record<string, OspfNodeConfig>, links: readonly EditorLink[], missing: ReadonlySet<string>,
) {
  return {
    members: Object.fromEntries(Object.entries(configs).filter(([id]) => !missing.has(id))),
    links: links.filter(link => !missing.has(link.from) && !missing.has(link.to)),
  };
}
