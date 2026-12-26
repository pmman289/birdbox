import type { OspfDomain } from "./inventory.js";

type OspfScope = Pick<OspfDomain, "nodeConfigs" | "links">;

/** Disabled and isolated members still belong to the domain. Include the
 * previous snapshot so removing a member cannot skip its withdrawal. */
export function ospfDomainNodeIds(...domains: (OspfScope | undefined | null)[]): string[] {
  const ids = new Set<string>();
  for (const domain of domains) {
    if (!domain) continue;
    for (const member of domain.nodeConfigs) ids.add(member.nodeId);
    for (const link of domain.links) {
      ids.add(link.fromNodeId);
      ids.add(link.toNodeId);
    }
  }
  return [...ids];
}
