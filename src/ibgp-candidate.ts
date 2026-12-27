import { checkSessionSteps } from "./policy-order.js";
import type { BgpSession, IbgpDomain, Inventory } from "../packages/contracts/src/inventory.js";
import { validateInventory } from "./bird-inventory.js";
import { normalizeSession } from "./bird-session.js";
import { fail, record } from "./errors.js";
import { derivedIbgpId, expandIbgpDomain, normalizeIbgpDomain } from "./ibgp-domain.js";
import { putResource } from "./inventory-domain.js";
import { resolveSubmittedSecrets } from "./inventory-redaction.js";
import { uniqueNodeIds } from "./resource-impact.js";
import { layoutPatch } from "./topology-layout.js";

type MakeId = (prefix: string) => string;

// Replace this domain's entries in place, dropping withdrawn ones. Moving
// sessions past unrelated protocols changes the rendered file on both ends.
function replaceManagedEntries<T extends Pick<BgpSession, "id" | "managedBy">>(
  current: T[], domainId: string, next: T[],
): T[] {
  const pending = new Map(next.map(entry => [entry.id, entry]));
  const result: T[] = [];
  for (const entry of current) {
    if (entry.managedBy?.domainId !== domainId) {
      result.push(entry);
      continue;
    }
    const replacement = pending.get(entry.id);
    if (replacement) {
      result.push(replacement);
      pending.delete(entry.id);
    }
  }
  return result.concat([...pending.values()]);
}

function assertDomainUnique(state: Inventory, id: string, name: string, excludedId: string | null = null): void {
  if (state.ibgpDomains.some((item) => item.id !== excludedId && item.id === id)) fail(409, "iBGP 域 ID 已存在");
  if (state.ibgpDomains.some((item) => item.id !== excludedId && item.name === name)) fail(409, "iBGP 域名称已存在");
}

function materializeDomain(input: Record<string, unknown>, previous: IbgpDomain | null, makeId: MakeId): IbgpDomain {
  const base = { ...(previous ?? {}), ...input } as Record<string, unknown>;
  const members = base.members === undefined ? [] : base.members;
  const requested = base.adjacencies === undefined ? [] : base.adjacencies;
  if (!Array.isArray(members)) fail(400, "iBGP 域成员必须是数组");
  if (!Array.isArray(requested)) fail(400, "iBGP 邻接必须是数组");
  const seed = normalizeIbgpDomain({
    ...base,
    id: previous?.id ?? base.id ?? makeId("ibgp"),
    members,
    adjacencies: [],
  });
  if (input.layout !== undefined) {
    seed.layout = layoutPatch(input.layout, new Set(seed.members.map((item) => item.nodeId)), "ibgp");
  }
  const previousIds = new Set(previous?.adjacencies.map((item) => item.id));
  const previousByPair = new Map((previous?.adjacencies ?? []).map((adjacency) => [
    `${adjacency.leftNodeId}:${adjacency.rightNodeId}`,
    adjacency,
  ]));
  const adjacencies = requested.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, `iBGP 邻接 ${index + 1} 必须是对象`);
    const pair = value as Record<string, unknown>;
    const leftNodeId = String(pair.leftNodeId ?? "").trim();
    const rightNodeId = String(pair.rightNodeId ?? "").trim();
    const old = previousByPair.get(`${leftNodeId}:${rightNodeId}`) ?? previousByPair.get(`${rightNodeId}:${leftNodeId}`);
    const reversed = old?.rightNodeId === leftNodeId;
    const rawId = old?.id ?? pair.id ?? makeId("ibgp_adj");
    const id = String(rawId || derivedIbgpId(seed.id, `_adj_${index + 1}`)).trim();
    if (!old && previousIds.has(id)) fail(400, "iBGP 邻接已属于其他节点对，请为新端点分配新的邻接 ID");
    if (pair.enabled !== undefined && typeof pair.enabled !== "boolean") fail(400, "iBGP 邻接启用状态必须是布尔值");
    return {
      id,
      leftNodeId,
      rightNodeId,
      enabled: pair.enabled ?? old?.enabled ?? true,
      leftSessionId: String(pair.leftSessionId ?? (reversed ? old.rightSessionId : old?.leftSessionId) ?? derivedIbgpId(id, "_left")),
      rightSessionId: String(pair.rightSessionId ?? (reversed ? old.leftSessionId : old?.rightSessionId) ?? derivedIbgpId(id, "_right")),
    };
  });
  return normalizeIbgpDomain({ ...seed, adjacencies });
}

function sessionUpdates(body: Record<string, unknown>, existing: BgpSession[]): BgpSession[] {
  if (body.sessionUpdates === undefined) return existing;
  if (!Array.isArray(body.sessionUpdates)) fail(400, "iBGP 会话更新必须是数组");
  const byId = new Map(existing.map((session) => [session.id, session]));
  const seen = new Set<string>();
  for (const value of body.sessionUpdates) {
    const item = record(value, "iBGP 会话更新必须是对象");
    const id = String(item.id ?? "");
    const previous = byId.get(id);
    if (!previous) fail(400, "iBGP 会话更新引用了当前邻接以外的会话");
    if (seen.has(id)) fail(400, "iBGP 会话更新包含重复的会话 ID");
    seen.add(id);
    if (item.nodeId !== undefined && item.nodeId !== previous.nodeId) fail(400, "iBGP 会话更新节点与邻接端点不匹配");
    byId.set(id, normalizeSession(resolveSubmittedSecrets({
      ...previous,
      ...item,
      id,
      nodeId: previous.nodeId,
      peerId: previous.peerId,
      localAsn: previous.localAsn,
      sessionType: "ibgp",
      managedBy: previous.managedBy,
    }, previous)));
  }
  return [...byId.values()];
}

// Follow an edited member default only for endpoints that used that default.
// An independently configured local address belongs to its session.
function previousSessions(previous: IbgpDomain | undefined, domain: IbgpDomain, current: Inventory): BgpSession[] {
  if (!previous) return [];
  const before = new Map(previous.members.map((member) => [member.nodeId, member.address]));
  const after = new Map(domain.members.map((member) => [member.nodeId, member.address]));
  return current.sessions.filter((item) => item.managedBy?.domainId === domain.id).map((item) => {
    const next = after.get(item.nodeId);
    return next && item.localAddress === before.get(item.nodeId) ? { ...item, localAddress: next } : item;
  });
}

export function ibgpCandidate(
  current: Inventory, body: Record<string, unknown>, makeId: MakeId,
  previous?: IbgpDomain, id?: string, reviewed?: BgpSession[],
) {
  const domain = materializeDomain({ ...body, id: id ?? previous?.id ?? (body.id || makeId("ibgp")) }, previous ?? null, makeId);
  assertDomainUnique(current, domain.id, domain.name, previous?.id ?? null);
  const candidate = structuredClone(current);
  const templates = reviewed ?? previousSessions(previous, domain, current);
  const initial = expandIbgpDomain(domain, candidate.nodes, templates);
  const updated = sessionUpdates(body, initial.sessions);
  const expanded = updated === initial.sessions ? initial : expandIbgpDomain(domain, candidate.nodes, updated);
  putResource(candidate.ibgpDomains, domain);
  candidate.peers = replaceManagedEntries(candidate.peers, domain.id, expanded.peers);
  candidate.sessions = replaceManagedEntries(candidate.sessions, domain.id, expanded.sessions);
  const inventory = validateInventory(candidate);
  const scope = uniqueNodeIds(previous?.members.map((member) => member.nodeId) ?? [], domain.members.map((member) => member.nodeId));
  const sessions = inventory.sessions.filter(item => item.managedBy?.domainId === domain.id);
  sessions.forEach(checkSessionSteps);
  return { domain, sessions, inventory, scope };
}
