import type { PolicyResource } from "@birdbox/contracts/api";
import type { CidrDefine, PolicyCollection, PolicyDefine } from "@birdbox/contracts/inventory";

export type DefineType = PolicyDefine["type"];

export interface Draft {
  nodeIds: string[] | null;
  type: DefineType;
  label: string;
  name: string;
  source: string;
  entrySourceKind: "manual" | "irr-as-set";
  asSet: string;
  server: string;
  databases: string;
  refreshIntervalSeconds: number;
  prefixLimit: number;
  allowMoreSpecific: boolean;
  sync: CidrDefine["sync"] | null;
  enabled: boolean;
}

export function defaultSource(kind: PolicyCollection, name: string): string {
  if (!name) return "";
  if (kind === "functions") return `function ${name}()\n{\n  return true;\n}`;
  if (kind === "filters") return `filter ${name}\n{\n  reject;\n}`;
  return "true";
}

function resourceSource(resource: PolicyResource): string {
  if ("source" in resource) return resource.source;
  if (resource.type === "expression") return resource.value;
  return resource.entries.join("\n");
}

export function draftFromResource(resource: PolicyResource | null): Draft {
  const cidr = resource && "type" in resource && resource.type !== "expression" ? resource : null;
  const irr = cidr?.entrySource.kind === "irr-as-set" ? cidr.entrySource : null;
  return {
    nodeIds: resource?.nodeIds === null || !resource ? null : [...resource.nodeIds],
    type: resource && "type" in resource ? resource.type : "cidr4",
    label: resource?.label ?? resource?.name ?? "",
    name: resource?.name ?? "",
    source: resource ? resourceSource(resource) : "",
    entrySourceKind: cidr?.entrySource.kind ?? "manual",
    asSet: irr?.asSet ?? "",
    server: irr?.server ?? "rr.ntt.net",
    databases: irr?.databases.join(",") ?? "RIPE,ARIN,APNIC,LACNIC,AFRINIC",
    refreshIntervalSeconds: irr?.refreshIntervalSeconds ?? 86400,
    prefixLimit: irr?.prefixLimit ?? 10000,
    allowMoreSpecific: irr?.allowMoreSpecific ?? false,
    sync: cidr?.sync ? { ...cidr.sync } : null,
    enabled: resource?.enabled ?? true,
  };
}

export function sourceDraftKey(draft: Draft) {
  return draft.type === "expression" ? "expression" : draft.type + ":" + draft.entrySourceKind;
}

function irrOptions(draft: Draft) {
  return {
    kind: "irr-as-set" as const, asSet: draft.asSet, server: draft.server,
    databases: draft.databases.split(",").map(item => item.trim()).filter(Boolean),
    prefixLimit: draft.prefixLimit, allowMoreSpecific: draft.allowMoreSpecific,
  };
}

export function irrLookup(draft: Draft) {
  if (draft.type === "expression" || draft.entrySourceKind !== "irr-as-set") return null;
  return { type: draft.type, entrySource: irrOptions(draft) };
}

export function policyBody(collection: PolicyCollection, draft: Draft, inventoryRevision: number | null) {
  const base = {
    nodeIds: draft.nodeIds, label: draft.label, name: draft.name, enabled: draft.enabled, inventoryRevision,
  };
  if (collection !== "defines") return { ...base, source: draft.source };
  if (draft.type === "expression") return { ...base, type: draft.type, value: draft.source };
  const entrySource = draft.entrySourceKind === "manual" ? { kind: "manual" as const }
    : { ...irrOptions(draft), refreshIntervalSeconds: draft.refreshIntervalSeconds };
  return { ...base, type: draft.type, entries: draft.source, entrySource };
}

/** Only active fields participate in the edit, so returning to a manual list
 * does not mark it dirty because a hidden IRR field changed. Snapshot entries
 * come from the controller and are never editable in dynamic mode. */
export function signatureOfDraft(collection: PolicyCollection, draft: Draft): string {
  const body = policyBody(collection, draft, null);
  if ("entrySource" in body && body.entrySource?.kind === "irr-as-set") {
    return JSON.stringify({ ...body, entries: undefined });
  }
  return JSON.stringify(body);
}
