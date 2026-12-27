import type { OspfLink } from "@birdbox/contracts/inventory";

/** Summarize editable link intent without exposing authentication options. */
export function ospfLinkChanges(before: OspfLink[], after: OspfLink[], names: ReadonlyMap<string, string>) {
  const changes: Record<string, string[]> = Object.create(null);
  const previous = new Map(before.map(link => [link.id, link]));
  function describe(link: OspfLink, detail: string) {
    const { fromNodeId: a, toNodeId: b, localInterface: local, remoteInterface: remote } = link;
    (changes[a] ??= []).push(`${local} ↔ ${names.get(b) ?? b} / ${remote} · ${detail}`);
    (changes[b] ??= []).push(`${remote} ↔ ${names.get(a) ?? a} / ${local} · ${detail}`);
  }
  for (const link of after) {
    const old = previous.get(link.id);
    previous.delete(link.id);
    if (!old || old.fromNodeId !== link.fromNodeId || old.toNodeId !== link.toNodeId) {
      if (old) describe(old, "移除链路");
      describe(link, "新增链路 · Cost " + link.cost);
      continue;
    }
    const parts: string[] = [];
    for (const [key, label] of [
      ["cost", "Cost"], ["area", "Area"], ["hello", "Hello"], ["dead", "Dead"],
      ["localInterface", "起点接口"], ["remoteInterface", "终点接口"],
    ] as const) {
      if (old[key] !== link[key]) parts.push(`${label} ${old[key]} → ${link[key]}`);
    }
    if (old.passive !== link.passive) parts.push(link.passive ? "启用被动模式" : "关闭被动模式");
    if (parts.length) describe(link, parts.join(" · "));
  }
  for (const link of previous.values()) describe(link, "移除链路");
  return changes;
}
