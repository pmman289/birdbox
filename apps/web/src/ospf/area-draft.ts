import type { OspfNodeConfig } from "@birdbox/contracts/inventory";
import type { EditorLink } from "./domain-draft";

type Members = Record<string, OspfNodeConfig>;
const backbone = "0.0.0.0";

/** Options and virtual links belong to a member. The area identifier on a
 * physical link, in contrast, is shared by both endpoints. */
export function domainAreaCount(members: Members, links: readonly EditorLink[]): number {
  const areas = new Set(links.map(link => link.area));
  for (const member of Object.values(members)) {
    for (const area of Object.keys(member.areaOptions ?? {})) areas.add(area);
    for (const link of member.virtualLinks ?? []) areas.add(link.area);
  }
  return areas.size;
}

/** Plan from a complete draft without mutating it. The caller presents the
 * impact and only installs this result after explicit confirmation. */
export function planAreaRemoval(area: string, members: Members, links: readonly EditorLink[]) {
  if (!area || area === backbone) return null;
  let linkCount = 0;
  let virtualCount = 0;
  const affected = new Set<string>();
  const nextLinks = links.map(link => {
    if (link.area !== area) return link;
    affected.add(link.from);
    affected.add(link.to);
    linkCount++;
    return { ...link, area: backbone };
  });
  const nextMembers = { ...members };
  for (const member of Object.values(members)) {
    const removed = member.virtualLinks?.filter(link => link.area === area).length ?? 0;
    if (!removed && !Object.hasOwn(member.areaOptions ?? {}, area)) continue;
    affected.add(member.nodeId);
    virtualCount += removed;
    const areaOptions = { ...member.areaOptions };
    delete areaOptions[area];
    const virtualLinks = member.virtualLinks?.filter(link => link.area !== area);
    nextMembers[member.nodeId] = { ...member, areaOptions, virtualLinks };
  }
  return { members: nextMembers, links: nextLinks, nodeCount: affected.size, linkCount, virtualCount };
}
