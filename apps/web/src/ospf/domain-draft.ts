import type { OspfDomainListResponse } from "@birdbox/contracts/api";
import type { OspfDomain, OspfLink, OspfAuthentication } from "@birdbox/contracts/inventory";

export interface EditorLink extends Omit<OspfLink, "fromNodeId" | "toNodeId" | "authentication" | "passive" | "endpoints" | "areaId"> {
  from: string;
  to: string;
  auth: OspfAuthentication["method"];
  mode: "active" | "passive";
}

export function editorLink(link: OspfLink & Partial<EditorLink>): EditorLink {
  const auth = typeof link.authentication === "string" ? link.authentication : link.authentication?.method;
  return {
    id: link.id, from: link.fromNodeId ?? link.from!, to: link.toNodeId ?? link.to!, area: link.area,
    localInterface: link.localInterface, remoteInterface: link.remoteInterface,
    cost: link.cost, hello: link.hello, dead: link.dead,
    mode: link.passive || link.mode === "passive" ? "passive" : "active",
    auth: auth ?? link.auth ?? "none",
    options: link.options, localOptions: link.localOptions, remoteOptions: link.remoteOptions,
    localInterfaceSource: link.localInterfaceSource, remoteInterfaceSource: link.remoteInterfaceSource,
  };
}

export function domainLink({ from, to, auth, mode, ...link }: EditorLink): OspfLink {
  return { ...link, fromNodeId: from, toNodeId: to, authentication: auth, passive: mode === "passive" };
}

export interface DomainSnapshot {
  inventoryRevision: number | null;
  inventory?: OspfDomainListResponse["inventory"];
  domains: OspfDomain[];
  activeIds: Set<string>;
  managedIds?: Set<string>;
  drafts: OspfDomainListResponse["drafts"];
  layout: OspfDomainListResponse["layout"];
}

export function readDomains(response: OspfDomainListResponse): DomainSnapshot {
  // Older controllers only returned applied domains. A saved-only draft
  // appears in the selector but does not yet have a PUT target.
  const active = response.drafts
    ? response.inventory?.ospfDomains ?? response.domains.filter(item => !Object.hasOwn(response.drafts, item.id))
    : response.domains;
  return {
    inventoryRevision: response.inventoryRevision ?? null,
    inventory: response.inventory,
    domains: response.domains,
    activeIds: new Set(active.map(item => item.id)),
    managedIds: response.inventory?.nodes ? new Set(response.inventory.nodes.map(node => node.id)) : undefined,
    drafts: response.drafts ?? {},
    layout: response.layout ?? {},
  };
}

/** Load the revision that belongs to this draft. Switching to another domain
 * must never adopt a stale draft's inventory version or its credentials. */
export function domainSelection(snapshot: DomainSnapshot, id: string, latest = false) {
  const draft = Object.hasOwn(snapshot.drafts, id) ? snapshot.drafts[id] : undefined;
  const applied = snapshot.activeIds.has(id);
  const useActive = latest && applied;
  const stored = !useActive && draft !== undefined;
  const active = applied ? snapshot.inventory?.ospfDomains?.find(item => item.id === id) : undefined;
  const domain = stored ? draft.domain : active ?? snapshot.domains.find(item => item.id === id);
  const revision = stored && !latest ? draft.inventoryRevision : snapshot.inventoryRevision;
  return {
    domain, draft, stored, revision, applied,
    conflict: revision !== snapshot.inventoryRevision,
    draftSavedAt: draft?.savedAt ?? null,
    useActiveCredentials: useActive && !!draft,
  };
}

/** A DELETE uses a saved identity. The operator may have renamed a local
 * draft without ever changing the active domain. */
export function deleteDomainPrompt(snapshot: DomainSnapshot, id: string, dirty: boolean): string | null {
  const { applied, domain, draft } = domainSelection(snapshot, id, true);
  if (!domain) return null;
  const details: string[] = [];
  if (applied) {
    details.push(`确认删除已生效的 OSPF 域“${domain.name}”？`);
    details.push(domain.links.length
      ? `将撤销生效配置及 ${domain.links.length} 条链路的邻接。`
      : "将撤销生效配置。当前域没有已配置的链路邻接。");
    if (draft) details.push(`同时删除已保存草稿“${draft.domain.name}”。`);
  } else if (draft) {
    details.push(`确认删除尚未应用的 OSPF 草稿“${draft.domain.name}”？不会撤销任何实际邻接。`);
  } else return null;
  if (dirty) details.push("本地未保存的修改也将丢失。");
  return details.join("\n");
}

/** When retaining local edits, keep the source of masked passwords if it
 * still exists. A draft saved elsewhere must not take over active credentials. */
export function rebaseDomain(selection: ReturnType<typeof domainSelection>, editingSavedDraft: boolean) {
  const stored = !!selection.draft && (editingSavedDraft || !selection.applied);
  return {
    stored,
    baseline: stored ? selection.draft?.domain : selection.domain,
    useActiveCredentials: !!selection.draft && selection.applied && !stored,
  };
}
