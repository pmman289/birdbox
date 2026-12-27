import type { PolicyResource } from "@birdbox/contracts/api";
import type { CidrDefine } from "@birdbox/contracts/inventory";
import { splitBirdPrefixEntries } from "../../../../packages/contracts/src/prefix-entries.js";
import { draftFromResource, type Draft } from "./policy-draft";

function manual(resource: PolicyResource | null | undefined): resource is CidrDefine {
  return !!resource && "entries" in resource && resource.entrySource.kind === "manual";
}

function entries(values: string[]) {
  return new Set(values.map(value => value.replace(/\s+/g, "").toLowerCase()));
}

function minus(left: Set<string>, right: Set<string>) {
  return [...left].filter(value => !right.has(value));
}

/** Merge additions only. A removal, replacement of the source, or divergent
 * metadata edits require an explicit decision. The server validates every
 * merged prefix in a fresh preview at the newest inventory revision. */
export function prefixConflict(base: PolicyResource | null, latest: PolicyResource | null | undefined, draft: Draft) {
  if (!manual(base) || !manual(latest) || base.id !== latest.id || base.type !== latest.type) return null;
  const original = entries(base.entries);
  const remote = entries(latest.entries);
  const compatible = draft.type === latest.type && draft.entrySourceKind === "manual";
  const local = entries(compatible ? splitBirdPrefixEntries(draft.source) : []);
  const theirs = minus(remote, original);
  const mine = minus(local, original);
  const pendingRemoval = minus(remote, local);
  const removedByOthers = minus(original, remote);
  const oldDraft = draftFromResource(base);
  const merged = draftFromResource(latest);
  let canMerge = compatible && !removedByOthers.length && !minus(original, local).length;
  for (const key of ["name", "label", "enabled", "nodeIds"] as const) {
    const own = JSON.stringify(draft[key]), saved = JSON.stringify(oldDraft[key]), current = JSON.stringify(merged[key]);
    if (own === saved) continue;
    if (current !== saved && own !== current) canMerge = false;
    Object.assign(merged, { [key]: draft[key] });
  }
  merged.source = [...remote, ...minus(local, remote)].join("\n");
  return { theirs, mine, pendingRemoval, removedByOthers, compatible,
    merged: canMerge && theirs.length && pendingRemoval.length ? merged : null };
}

export function removingRemote(added: string[], candidate: PolicyResource | undefined) {
  if (!candidate || !added.length) return [];
  if (!("entries" in candidate)) return added;
  return minus(new Set(added), entries(candidate.entries));
}
