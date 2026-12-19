import { normalizeLayout } from "./topology-layout.js";
import type { IbgpPreviewSide } from "../packages/contracts/src/api.js";
import type { BgpSession, IbgpDomain, Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { extractBgpProtocolConfig } from "../packages/contracts/src/config-snippet.js";
import type { MutationService } from "./application-contracts.js";
import { validateInventory } from "./bird.js";
import type { DomainOperations } from "./resource-operations.js";
import { fail } from "./errors.js";
import { assertInventoryRevision, PreviewCache, topologyHash } from "./preview-cache.js";
import { uniqueNodeIds } from "./resource-impact.js";
import { normalizeSession } from "./bird-session.js";
import { resourcePreview } from "./config-preflight.js";
import { expandIbgpDomain, normalizeIbgpDomain } from "./ibgp-domain.js";
import { putResource } from "./inventory-domain.js";
import { resolveSubmittedSecrets, restoreSecretPlaceholders } from "./inventory-redaction.js";
import { logger } from "./logger.js";

type Operations = Pick<MutationService,
  "listIbgpDomains" | "previewIbgpDomain" | "createIbgpDomain" |
  "updateIbgpDomain" | "deleteIbgpDomain" | "updateIbgpDomainLayout"
>;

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

export function createIbgpApplicationService(operations: DomainOperations): Operations {
  const { store, makeId, event, events, previewConfigs, mutateResources, discardDomainLayout } = operations;

  function domainNodeIds(domain: IbgpDomain): string[] {
    return uniqueNodeIds(domain.members.map((member) => member.nodeId));
  }

  // Legacy domains kept a member snapshot. Expose newly managed nodes in the
  // workspace without creating sessions or mutating persisted state.
  function domainWithCurrentNodes(domain: IbgpDomain, nodes: readonly ManagedNode[]): IbgpDomain {
    const members = [...domain.members];
    const known = new Set(members.map((member) => member.nodeId));
    for (const node of nodes) {
      if (known.has(node.id)) continue;
      // normalizeIbgpDomain requires a valid address. For a node without an
      // explicit IGP address, use its existing router ID as a display-only
      // fallback; the user can replace it before saving an adjacency.
      members.push({ nodeId: node.id, address: node.igpAddress ?? node.routerId });
      known.add(node.id);
    }
    return members.length === domain.members.length
      ? domain
      : { ...domain, members };
  }

  // Keep canvas coordinates out of the inventory snapshots used by CAS and
  // deployment recovery. Old inventories provide the initial positions.
  function withIbgpLayout(domain: IbgpDomain, positions?: IbgpDomain["layout"]): IbgpDomain {
    if (!positions) return domain;
    const members = new Set(domain.members.map(member => member.nodeId));
    // Historical position records may have no locked field. Overlay them as stored.
    const layout = Object.fromEntries(Object.entries({ ...domain.layout, ...positions }).filter(([id]) => members.has(id)));
    return { ...domain, layout };
  }

  function assertDomainUnique(state: Inventory, id: string, name: string, excludedId: string | null = null): void {
    if (state.ibgpDomains.some((item) => item.id !== excludedId && item.id === id)) fail(409, "iBGP 域 ID 已存在");
    if (state.ibgpDomains.some((item) => item.id !== excludedId && item.name === name)) fail(409, "iBGP 域名称已存在");
  }

  function materializeDomain(input: Record<string, unknown>, previous: IbgpDomain | null = null): IbgpDomain {
    const restoredInput = previous ? restoreSecretPlaceholders(input, previous) : input;
    const base = { ...(previous ?? {}), ...restoredInput } as Record<string, unknown>;
    const members = Array.isArray(base.members) ? base.members : previous?.members ?? [];
    const requested = Array.isArray(base.adjacencies) ? base.adjacencies : [];
    const seed = normalizeIbgpDomain({
      ...base,
      id: previous?.id ?? base.id ?? makeId("ibgp"),
      members,
      adjacencies: [],
    });
    const previousByPair = new Map((previous?.adjacencies ?? []).map((adjacency) => [
      `${adjacency.leftNodeId}:${adjacency.rightNodeId}`,
      adjacency,
    ]));
    const adjacencies = requested.map((value, index) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, `iBGP 邻接 ${index + 1} 必须是对象`);
      const pair = value as Record<string, unknown>;
      const leftNodeId = String(pair.leftNodeId ?? "");
      const rightNodeId = String(pair.rightNodeId ?? "");
      const old = previousByPair.get(`${leftNodeId}:${rightNodeId}`) ?? previousByPair.get(`${rightNodeId}:${leftNodeId}`);
      const reversed = old?.rightNodeId === leftNodeId;
      const rawId = old?.id ?? pair.id ?? makeId("ibgp_adj");
      const id = String(rawId || `${seed.id}_adj_${index + 1}`);
      return {
        id,
        leftNodeId,
        rightNodeId,
        enabled: pair.enabled !== false,
        leftSessionId: String(pair.leftSessionId ?? (reversed ? old.rightSessionId : old?.leftSessionId) ?? `${id}_left`),
        rightSessionId: String(pair.rightSessionId ?? (reversed ? old.leftSessionId : old?.rightSessionId) ?? `${id}_right`),
      };
    });
    return normalizeIbgpDomain({ ...seed, adjacencies });
  }

  function sessionUpdates(body: Record<string, unknown>, existing: BgpSession[]): BgpSession[] {
    const updates = Array.isArray(body.sessionUpdates) ? body.sessionUpdates : [];
    const byId = new Map(existing.map((session) => [session.id, session]));
    for (const value of updates) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const item = value as Record<string, unknown>;
      const id = String(item.id ?? "");
      const previous = byId.get(id);
      if (previous) {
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
    }
    return [...byId.values()];
  }

  function expandDomainWithUpdates(
    domain: IbgpDomain,
    nodes: ManagedNode[],
    body: Record<string, unknown>,
    existing: BgpSession[] = [],
  ) {
    const initial = expandIbgpDomain(domain, nodes, existing);
    return expandIbgpDomain(domain, nodes, sessionUpdates(body, initial.sessions));
  }

  const ibgpPreviews = new PreviewCache<{ domain: IbgpDomain; sessions: BgpSession[] }>();
  function ibgpHash(domain: IbgpDomain, sessions: BgpSession[]): string {
    return topologyHash({ domain, sessions });
  }
  function ibgpCandidate(current: Inventory, body: Record<string, unknown>, previous?: IbgpDomain, id?: string, existing?: BgpSession[]) {
    const domain = materializeDomain({ ...body, id: id ?? previous?.id ?? (body.id || makeId("ibgp")) }, previous ?? null);
    assertDomainUnique(current, domain.id, domain.name, previous?.id ?? null);
    const candidate = structuredClone(current);
    const expanded = expandDomainWithUpdates(domain, candidate.nodes, body, existing ?? current.sessions.filter(item => item.managedBy?.domainId === domain.id));
    putResource(candidate.ibgpDomains, domain);
    candidate.peers = replaceManagedEntries(candidate.peers, domain.id, expanded.peers);
    candidate.sessions = replaceManagedEntries(candidate.sessions, domain.id, expanded.sessions);
    const inventory = validateInventory(candidate);
    const scope = uniqueNodeIds(previous ? domainNodeIds(previous) : [], domainNodeIds(domain));
    const sessions = inventory.sessions.filter(item => item.managedBy?.domainId === domain.id);
    return { domain, sessions, inventory, scope };
  }
  async function saveIbgp(body: Record<string, unknown>, domainId?: string) {
    let affected: string[] = [];
    const { state, result: domain, deployment } = await mutateResources((draft, current) => {
      const token = ibgpPreviews.get(body.previewId);
      assertInventoryRevision(body, store.revisionOf(current), "iBGP");
      if (body.mode !== undefined && body.mode !== "apply") fail(400, "iBGP 保存模式不合法");
      const id = domainId ?? token?.domain.id ?? (body.id ? String(body.id) : makeId("ibgp"));
      const previous = draft.ibgpDomains.find(item => item.id === id);
      if (domainId && !previous) fail(404, "iBGP 域不存在");
      if (!domainId && previous) fail(409, "iBGP 域已存在，请重新加载", "STATE_CONFLICT");
      if (body.mode === "apply" || body.previewId !== undefined) {
        if (!token || token.domain.id !== id || body.candidateHash !== token.hash || body.inventoryRevision !== token.revision) fail(409, "iBGP 预检已失效，请重新预检当前草稿", "IBGP_PREVIEW_STALE");
        if (token.revision !== store.revisionOf(current)) fail(409, "iBGP 库存已变化，请加载最新版本并对比", "STATE_CONFLICT");
      }
      const restored = token ? restoreSecretPlaceholders(body, { ...token.domain, sessionUpdates: token.sessions }) : body;
      const candidate = ibgpCandidate(draft, restored, previous, id, token?.sessions);
      if (token && ibgpHash(candidate.domain, candidate.sessions) !== token.hash) fail(409, "iBGP 草稿已变化，请重新预检", "IBGP_PREVIEW_STALE");
      affected = candidate.scope;
      Object.assign(draft, candidate.inventory);
      return candidate.domain;
    }, () => affected);
    event("success", `已${domainId ? "更新" : "创建"} iBGP 域 ${domain.name}`);
    let saved = domain;
    try {
      const layouts = await store.readTopologyLayouts("ibgp");
      saved = withIbgpLayout(domain, layouts[`domain:${domain.id}`]);
    } catch (error) {
      logger.warn("iBGP 域已保存，但未能读取最新拓扑坐标", { domainId: domain.id, error: String(error) });
    }
    return { status: domainId ? 200 : 201, payload: { domain: saved, inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
  }

  return {
    async listIbgpDomains(previewId) {
      const state = await store.read();
      const layouts = await store.readTopologyLayouts("ibgp");
      const domains = state.ibgpDomains.map(domain =>
        withIbgpLayout(domainWithCurrentNodes(domain, state.nodes), layouts[`domain:${domain.id}`]));
      const inventoryRevision = store.revisionOf(state);
      const comparison = ibgpPreviews.comparison(previewId, inventoryRevision, ticket => {
        const domain = state.ibgpDomains.find(item => item.id === ticket.domain.id);
        const sessions = state.sessions.filter(item => item.managedBy?.domainId === ticket.domain.id);
        return !!domain && ibgpHash(domain, sessions) === ticket.hash;
      });
      // The domain list includes selectable cards. Keep the embedded inventory
      // authoritative so clients can distinguish stored and available members.
      return { status: 200, payload: { domains, inventoryRevision, inventory: state, ...comparison } };
    },

    async previewIbgpDomain(body, signal) {
      const current = await store.read();
      assertInventoryRevision(body, store.revisionOf(current), "iBGP");
      const requestedId = body.id ? String(body.id) : undefined;
      const previous = current.ibgpDomains.find(item => item.id === requestedId);
      const candidate = ibgpCandidate(current, body, previous);
      const revision = store.revisionOf(current);
      const previews = await previewConfigs(current, candidate.inventory, candidate.scope, { signal });
      const configs = previews.filter(item => item.checked)
        .map(item => ({ ...resourcePreview(item), previousConfig: item.previousConfig, nodeName: item.nodeName }));
      const byNode = new Map(previews.map(item => [item.nodeId, item]));
      const byAdjacency = new Map(candidate.domain.adjacencies.map(item => [item.id, item]));
      const sides: IbgpPreviewSide[] = candidate.sessions.map(session => {
        const entry = byNode.get(session.nodeId);
        const adjacency = byAdjacency.get(session.managedBy?.adjacencyId ?? "");
        if (!entry || !adjacency) fail(500, "iBGP 会话缺少对应节点或邻接");
        return {
          side: adjacency.leftSessionId === session.id ? "left" : "right",
          nodeId: session.nodeId, nodeName: entry.nodeName, session,
          config: extractBgpProtocolConfig(entry.config, session.protocolName) ?? "",
          validation: entry.validation,
        };
      });
      const valid = configs.every(item => item.validation.ok);
      const candidateHash = ibgpHash(candidate.domain, candidate.sessions);
      const previewId = ibgpPreviews.issue(valid ? { domain: candidate.domain, sessions: candidate.sessions, hash: candidateHash, revision } : null);
      return { status: 200, payload: { valid, domain: candidate.domain, sessions: candidate.sessions, affectedNodeIds: configs.map(item => item.nodeId), sides, configs, inventoryRevision: revision, previewId, candidateHash } };
    },

    createIbgpDomain(body) {
      return saveIbgp(body);
    },

    updateIbgpDomain(domainId, body) {
      return saveIbgp(body, domainId);
    },

    async deleteIbgpDomain(domainId, body = {}) {
      const { state, result: domain, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "iBGP");
        const target = draft.ibgpDomains.find(item => item.id === domainId);
        if (!target) fail(404, "iBGP 域不存在");
        draft.ibgpDomains = draft.ibgpDomains.filter(item => item.id !== domainId);
        draft.peers = draft.peers.filter(peer => peer.managedBy?.domainId !== domainId);
        draft.sessions = draft.sessions.filter(session => session.managedBy?.domainId !== domainId);
        return target;
      }, target => domainNodeIds(target));
      await discardDomainLayout("ibgp", domainId);
      event("success", `已删除 iBGP 域 ${domain.name}`);
      return { status: 200, payload: { inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
    },

    async updateIbgpDomainLayout(domainId, body) {
      const state = await store.read();
      const target = state.ibgpDomains.find(item => item.id === domainId);
      if (!target) fail(404, "iBGP 域不存在");
      if (!body.layout || typeof body.layout !== "object" || Array.isArray(body.layout)) fail(400, "拓扑布局必须是对象");
      const displayed = domainWithCurrentNodes(target, state.nodes);
      const patch = normalizeLayout(body.layout, new Set(displayed.members.map(item => item.nodeId)), "ibgp");
      const saved = await store.saveTopologyLayout("ibgp", `domain:${domainId}`, patch);
      const domain = withIbgpLayout(displayed, saved);
      return { status: 200, payload: { domain, inventory: state, inventoryRevision: store.revisionOf(state) } };
    },
  };
}
