import { layoutPatch, normalizeLayout } from "./topology-layout.js";
import type { OspfDomain } from "../packages/contracts/src/inventory.js";
import type { MutationService } from "./application-contracts.js";
import { validateInventory } from "./bird.js";
import type { DomainOperations } from "./resource-operations.js";
import { fail } from "./errors.js";
import { assertInventoryRevision, PreviewCache, topologyHash } from "./preview-cache.js";
import { uniqueNodeIds } from "./resource-impact.js";
import { configBundleText } from "./config-bundle.js";
import { configBundleForNode, findNode } from "./inventory-domain.js";
import { resolveOspfCredentials } from "./ospf-credentials.js";
import { normalizeOspfDomain, ospfDomainNodeIds, toOspfDomainModel } from "./ospf.js";

type Operations = Pick<MutationService,
  "listOspfDomains" | "previewOspfDomain" | "renderOspfDomain" | "createOspfDomain" |
  "updateOspfDomain" | "deleteOspfDomain" | "updateOspfDomainLayout" | "updateOspfLayout"
>;

export function createOspfApplicationService(operations: DomainOperations): Operations {
  const { store, makeId, event, events, previewConfigs, mutateResources, discardDomainLayout, withDeploymentLock } = operations;

  function materializeOspf(input: Record<string, unknown>, previous: OspfDomain | null, credentials = previous): OspfDomain {
    for (const key of ["nodeConfigs", "links", "members", "areas"] as const) {
      if (input[key] !== undefined && !Array.isArray(input[key])) fail(400, `OSPF ${key} 必须是数组`);
    }
    const restoredInput = resolveOspfCredentials(input, credentials);
    const candidate = { ...(previous ?? {}), ...restoredInput, id: previous?.id ?? input.id ?? makeId("ospf") } as Record<string, unknown>;
    // The editor may submit the compact shape for a structured saved domain.
    // Stale projections must not override its edited nodes and endpoints.
    if (Array.isArray(restoredInput.nodeConfigs) && !Array.isArray(restoredInput.members)) {
      delete candidate.members;
      delete candidate.areas;
    }
    const domain = normalizeOspfDomain(candidate);
    if (input.layout !== undefined) {
      domain.layout = layoutPatch(input.layout, new Set(domain.nodeConfigs.map((item) => item.nodeId)), "ospf");
    }
    return domain;
  }

  function withLayout(domain: OspfDomain, positions?: OspfDomain["layout"]) {
    if (!positions) return toOspfDomainModel(domain);
    const members = new Set(domain.nodeConfigs.map(item => item.nodeId));
    const layout = normalizeLayout({ ...domain.layout, ...positions }, members, "ospf");
    return toOspfDomainModel({ ...domain, layout });
  }

  async function ospfCandidate(body: Record<string, unknown>) {
    const current = await store.read();
    assertInventoryRevision(body, store.revisionOf(current), "OSPF");
    const id = body.id === undefined || body.id === "" ? makeId("ospf") : String(body.id);
    const previous = current.ospfDomains.find((item) => item.id === id) ?? null;
    const storedDraft = await store.readOspfDraft(id, body.draftSavedAt);
    const credentials = storedDraft && body.useActiveCredentials !== true ? storedDraft.domain : previous;
    const domain = materializeOspf({ ...body, id }, previous, credentials);
    const candidate = structuredClone(current);
    const index = candidate.ospfDomains.findIndex((item) => item.id === id);
    if (index >= 0) candidate.ospfDomains[index] = domain;
    else candidate.ospfDomains.push(domain);
    const inventory = validateInventory(candidate);
    // Removing a member also deploys a configuration to that former member.
    // Include it in preview/preflight so the preview covers the entire write.
    const affected = uniqueNodeIds(previous ? ospfDomainNodeIds(previous) : [], ospfDomainNodeIds(domain));
    return { domain, inventory, affected, current, draftSavedAt: storedDraft?.savedAt ?? null };
  }

  const ospfPreviews = new PreviewCache<{ domain: OspfDomain; draftSavedAt: string | null }>(100);
  function ospfCandidateHash(domain: OspfDomain): string {
    return topologyHash(normalizeOspfDomain(toOspfDomainModel(domain)));
  }
  async function saveOspfDraft(body: Record<string, unknown>, domainId?: string) {
    return withDeploymentLock(async () => {
      if (domainId && body.id && body.id !== domainId) fail(409, "OSPF 域 ID 与提交目标不一致", "STATE_CONFLICT");
      const { domain, current, draftSavedAt } = await ospfCandidate({ ...body, ...(domainId ? { id: domainId } : {}) });
      const revision = store.revisionOf(current);
      if (current.ospfDomains.some((item) => item.id !== domain.id && item.name === domain.name)) fail(409, "OSPF 域名称已存在");
      await store.saveOspfDraft(domain, revision, draftSavedAt);
      return { status: 200, payload: { domain: toOspfDomainModel(domain), inventoryRevision: revision, draft: true, deployment: { applied: false, nodeIds: [], nodes: [], sessions: [] } } };
    });
  }
  async function saveOspf(body: Record<string, unknown>, domainId?: string) {
    let affected: string[] = [];
    const id = domainId ?? (body.id ? String(body.id) : ospfPreviews.get(body.previewId)?.domain.id ?? makeId("ospf"));
    let draftSavedAt = body.draftSavedAt;
    const { state, result: domain, deployment } = await mutateResources((draft, current) => {
      const token = ospfPreviews.get(body.previewId);
      const revision = assertInventoryRevision(body, store.revisionOf(current), "OSPF");
      if (body.mode !== undefined && body.mode !== "apply") fail(400, "无效的 OSPF 保存模式");
      const previous = draft.ospfDomains.find(item => item.id === id) ?? null;
      if (domainId && body.id && body.id !== domainId) fail(409, "OSPF 域 ID 与提交目标不一致", "OSPF_PREVIEW_STALE");
      if (domainId && !previous) fail(404, "OSPF 域不存在");
      if (!domainId && previous) fail(409, "OSPF 域已存在，请重新加载", "STATE_CONFLICT");
      if (body.mode === "apply" || body.previewId !== undefined) {
        if (!token || token.domain.id !== id || body.candidateHash !== token.hash) fail(409, "预检已失效，请重新预检当前草稿", "OSPF_PREVIEW_STALE");
        if (token.revision !== revision) fail(409, "库存已变化，请对比后重新预检", "STATE_CONFLICT");
        if (draftSavedAt !== undefined && draftSavedAt !== token.draftSavedAt) {
          fail(409, "OSPF 草稿版本与预检不一致，请重新预检", "STATE_CONFLICT");
        }
        draftSavedAt = token.draftSavedAt;
      }
      const updated = materializeOspf({ ...body, id }, previous, token?.domain);
      if (token && ospfCandidateHash(updated) !== token.hash) fail(409, "草稿已变化，请重新预检", "OSPF_PREVIEW_STALE");
      if (draft.ospfDomains.some(item => item.id !== id && item.name === updated.name)) fail(409, "OSPF 域名称已存在");
      affected = uniqueNodeIds(previous ? ospfDomainNodeIds(previous) : [], ospfDomainNodeIds(updated));
      const index = draft.ospfDomains.findIndex(item => item.id === id);
      if (index < 0) draft.ospfDomains.push(updated);
      else draft.ospfDomains[index] = updated;
      return updated;
    }, () => affected, { prepareState: () => store.prepareOspfDraftRemoval(id, draftSavedAt) });
    event("success", `已${domainId ? "更新" : "创建"} OSPF 域 ${domain.name}`);
    return { status: domainId ? 200 : 201, payload: { domain: toOspfDomainModel(domain), inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
  }

  return {
    async listOspfDomains(previewId) {
      const state = await store.read();
      const [drafts, layouts] = await Promise.all([store.readOspfDrafts(), store.readTopologyLayouts("ospf")]);
      const domains = state.ospfDomains.map(domain => withLayout(domain, layouts[`domain:${domain.id}`]));
      const liveIds = new Set(domains.map(domain => domain.id));
      for (const { domain } of Object.values(drafts)) if (!liveIds.has(domain.id)) domains.push(toOspfDomainModel(domain));
      const layout = normalizeLayout({ ...state.ospfLayout, ...layouts.global }, new Set(state.nodes.map(node => node.id)), "global");
      const inventoryRevision = store.revisionOf(state);
      const comparison = ospfPreviews.comparison(previewId, inventoryRevision, ticket => {
        const domain = state.ospfDomains.find(item => item.id === ticket.domain.id);
        return !!domain && ospfCandidateHash(domain) === ticket.hash;
      });
      return { status: 200, payload: { domains, drafts, layout, inventoryRevision, inventory: state, ...comparison } };
    },

    async updateOspfLayout(body) {
      const state = await store.read();
      assertInventoryRevision(body, store.revisionOf(state), "OSPF");
      const members = new Set(state.nodes.map(node => node.id));
      const layout = layoutPatch(body.layout, members, "global");
      const saved = Object.keys(layout).length
        ? await store.saveTopologyLayout("ospf", "global", layout)
        : (await store.readTopologyLayouts("ospf")).global;
      return { status: 200, payload: { layout: normalizeLayout(saved, members, "global"), inventoryRevision: store.revisionOf(state) } };
    },

    async previewOspfDomain(body, signal) {
      const { domain, inventory, affected, current, draftSavedAt } = await ospfCandidate(body);
      const configs = (await previewConfigs(current, inventory, affected, { signal }))
        .map(({ nodeId, config, changes, checked, validation }) => ({ nodeId, config, diff: changes, checked, validation }));
      // Draft writes do not increment the live inventory revision. Recheck
      // both independently before issuing a ticket after remote preflight.
      await store.readOspfDraft(domain.id, draftSavedAt);
      signal?.throwIfAborted();
      const valid = configs.every((item) => item.validation.ok);
      const candidateHash = ospfCandidateHash(domain);
      const previewId = ospfPreviews.issue(valid ? { domain, draftSavedAt, hash: candidateHash, revision: store.revisionOf(current) } : null);
      return {
        status: 200,
        payload: {
          valid, previewId, candidateHash, inventoryRevision: store.revisionOf(current),
          diagnostics: configs.flatMap((item) => item.validation.ok ? [] : [{ nodeId: item.nodeId, message: item.validation.stderr || item.validation.stdout || "节点预检失败", code: item.validation.code ?? null }]),
          domain: toOspfDomainModel(domain),
          configs,
        },
      };
    },

    async renderOspfDomain(body) {
      const { domain, inventory, affected } = await ospfCandidate(body);
      const configs = affected.map((nodeId) => ({ nodeId, config: configBundleText(configBundleForNode(inventory, findNode(inventory, nodeId))) }));
      return { status: 200, payload: { domain: toOspfDomainModel(domain), configs } };
    },

    async createOspfDomain(body) {
      return body.mode === "draft" ? saveOspfDraft(body) : saveOspf(body);
    },

    async updateOspfDomain(domainId, body) {
      return body.mode === "draft" ? saveOspfDraft(body, domainId) : saveOspf(body, domainId);
    },

    async deleteOspfDomain(domainId, body = {}) {
      if (!(await store.read()).ospfDomains.some(item => item.id === domainId)) {
        return withDeploymentLock(async () => {
          const current = await store.read();
          assertInventoryRevision(body, store.revisionOf(current), "OSPF");
          if (current.ospfDomains.some(item => item.id === domainId)) fail(409, "此域刚刚已应用，请对比后重新删除", "STATE_CONFLICT");
          await store.deleteOspfDraft(domainId, body.draftSavedAt);
          return { status: 200, payload: { inventory: current, inventoryRevision: store.revisionOf(current), deployment: { applied: false, nodeIds: [], nodes: [], sessions: [] }, events: events() } };
        });
      }
      const { state, result: domain, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "OSPF");
        const index = draft.ospfDomains.findIndex((item) => item.id === domainId);
        if (index < 0) fail(404, "OSPF 域不存在");
        const target = draft.ospfDomains[index];
        if (!target) fail(404, "OSPF 域不存在");
        draft.ospfDomains.splice(index, 1);
        return target;
      }, target => ospfDomainNodeIds(target), {
        prepareState: () => store.prepareOspfDraftRemoval(domainId, body.draftSavedAt),
      });
      await discardDomainLayout("ospf", domainId);
      event("success", `已删除 OSPF 域 ${domain.name}`);
      return { status: 200, payload: { inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
    },

    async updateOspfDomainLayout(domainId, body) {
      const state = await store.read(), target = state.ospfDomains.find(item => item.id === domainId);
      if (!target) fail(404, "OSPF 域不存在");
      assertInventoryRevision(body, store.revisionOf(state), "OSPF");
      const normalized = layoutPatch(body.layout, new Set(target.nodeConfigs.map(config => config.nodeId)), "ospf");
      const saved = Object.keys(normalized).length
        ? await store.saveTopologyLayout("ospf", `domain:${domainId}`, normalized)
        : (await store.readTopologyLayouts("ospf"))[`domain:${domainId}`];
      return { status: 200, payload: { domain: withLayout(target, saved), inventoryRevision: store.revisionOf(state) } };
    },
  };
}
