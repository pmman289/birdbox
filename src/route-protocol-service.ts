import type { Inventory, StaticRouteAction } from "../packages/contracts/src/inventory.js";
import type { MutationService } from "./application-contracts.js";
import { normalizeDirectProtocol, normalizeKernelProtocol } from "./bird-system-protocols.js";
import { putResource } from "./inventory-domain.js";
import { normalizePipeProtocol } from "./bird-pipe.js";
import { normalizeStaticProtocol, validateInventory } from "./bird.js";
import { enabledResourceProbe, resourcePreview } from "./config-preflight.js";
import { fail } from "./errors.js";
import { assertInventoryRevision, PreviewCache, previewHash } from "./preview-cache.js";
import { resourceChangeNodeIds, resourceNodeIds } from "./resource-impact.js";
import type { ResourceOperations } from "./resource-operations.js";

type Collection = "pipeProtocols" | "staticProtocols" | "directProtocols" | "kernelProtocols";
type Resource = Inventory[Collection][number];
type Body = Record<string, unknown>;
type Operations = Pick<MutationService,
  "getSystemProtocolContext" | "previewSystemProtocol" |
  "createDirect" | "updateDirect" | "deleteDirect" | "createKernel" | "updateKernel" | "deleteKernel" |
  "previewPipe" | "createPipe" | "updatePipe" | "deletePipe" |
  "previewStatic" | "createStatic" | "updateStatic" | "deleteStatic"
>;

function putCandidate(draft: Inventory, collection: Collection, body: Body, id: string) {
  if (collection === "directProtocols") {
    const previous = draft.directProtocols.find(item => item.id === id);
    putResource(draft.directProtocols, normalizeDirectProtocol({ ...previous, ...body, id }));
  } else if (collection === "kernelProtocols") {
    const previous = draft.kernelProtocols.find(item => item.id === id);
    const input = { ...previous, ...body, id };
    if (Object.hasOwn(body, "importPolicy") && !Object.hasOwn(body, "importPolicies")) delete input.importPolicies;
    putResource(draft.kernelProtocols, normalizeKernelProtocol(input));
  } else if (collection === "pipeProtocols") {
    const previous = draft.pipeProtocols.find(item => item.id === id);
    const input = { ...previous, ...body, id };
    if (Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds")) delete input.nodeIds;
    putResource(draft.pipeProtocols, normalizePipeProtocol(input));
  } else {
    const previous = draft.staticProtocols.find(item => item.id === id);
    if (previous && Object.hasOwn(body, "nodeId") && body.nodeId !== previous.nodeId) {
      fail(409, "Static 资源不可直接移动到其他节点，请删除后重新添加");
    }
    const input = { ...previous, ...body, id };
    if (Object.hasOwn(body, "import") && !Object.hasOwn(body, "importPolicy")) delete input.importPolicy;
    if (previous && Object.hasOwn(body, "action") && !Object.hasOwn(body, "routeActions") && body.action != null && body.action !== "") {
      input.routeActions = Object.fromEntries(Object.keys(previous.routeActions)
        .map(prefix => [prefix, structuredClone(body.action) as StaticRouteAction]));
    }
    putResource(draft.staticProtocols, normalizeStaticProtocol(input));
  }
  const state = validateInventory(draft);
  const resource = state[collection].find(item => item.id === id)!;
  return { state, resource };
}

/** Build previews and commits from the same normalized operation. */
export function createRouteProtocolService(options: ResourceOperations): Operations {
  const { store, mutateResources, makeId, event, events, previewConfigs, checkDisabled } = options;

  function operations(collection: Collection, label: "Pipe" | "Static" | "Direct" | "Kernel") {
    const previews = new PreviewCache<{ resourceId: string }>();
    const system = collection === "directProtocols" || collection === "kernelProtocols";
    const staleCode = system ? "PROTOCOL_PREVIEW_STALE" : label.toUpperCase() + "_PREVIEW_STALE";

    const displayName = (resource: Resource) => system ? resource.label : resource.name;

    function candidate(current: Inventory, draft: Inventory, body: Body, resourceId?: string) {
      const revision = assertInventoryRevision(body, store.revisionOf(current), label);
      if (body.mode !== undefined && body.mode !== "apply") fail(400, `${label} 保存模式不合法`);
      const ticket = previews.get(body.previewId);
      if ((body.mode === "apply" || body.previewId !== undefined) && !ticket) {
        fail(409, `${label} 预检已失效，请重新预检`, staleCode);
      }
      if (ticket && ticket.revision !== revision) fail(409, "库存已变化，请重新预检并对比变更", "STATE_CONFLICT");
      const id = resourceId ?? ticket?.resourceId ?? makeId(label.toLowerCase());
      const previous = current[collection].find(item => item.id === id);
      if (resourceId && !previous) fail(404, `${label} 资源不存在`);
      if (!resourceId && previous) fail(409, "资源已存在，请重新加载", "STATE_CONFLICT");
      const { state, resource } = putCandidate(draft, collection, body, id);
      if (ticket && (ticket.resourceId !== id || ticket.hash !== previewHash(resource)
        || ((system || body.candidateHash !== undefined) && body.candidateHash !== ticket.hash))) {
        fail(409, `${label} 草稿已变化，请重新预检`, staleCode);
      }
      const scope = resourceChangeNodeIds(current, previous ?? resource, resource);
      if (system && !scope.length) fail(400, "请至少选择一个可用节点");
      return { state, resource, revision, scope };
    }

    async function preview(body: Body, signal?: AbortSignal) {
      const current = await store.read();
      if (body.id !== undefined && (typeof body.id !== "string" || !body.id)) fail(404, `${label} 资源不存在`);
      const { state, resource, revision, scope } = candidate(current, structuredClone(current), body, body.id);
      const probe = enabledResourceProbe(state, collection, resource.id);
      const checks = await previewConfigs(current, state, scope, {
        signal, probe, mainOnly: !system, style: system ? "compact" : "unified",
      });
      const configs = system ? checks.map(resourcePreview)
        : checks.map(check => ({ ...resourcePreview(check), previousConfig: check.previousConfig }));
      const valid = configs.every(item => item.validation.ok);
      const candidateHash = previewHash(resource);
      const previewId = previews.issue(valid ? { resourceId: resource.id, revision, hash: candidateHash } : null);
      return { status: 200, payload: { valid, previewId, candidateHash, inventoryRevision: revision, resource, configs } };
    }

    async function save(body: Body, id?: string) {
      const { state, result, deployment } = await mutateResources(async (draft, current) => {
        const { state, resource, scope } = candidate(current, draft, body, id);
        if (!resource.enabled) await checkDisabled(state, collection, resource.id);
        return { resource, scope };
      }, change => change.scope);
      const { resource } = result;
      event("success", `已${id ? "更新" : "添加"} ${label} 资源 ${displayName(resource)}`, !system && "nodeId" in resource ? resource.nodeId : null);
      return { status: id ? 200 : 201, payload: { resource, inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
    }

    async function remove(id: string, body: Body = {}) {
      const { state, result, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), label);
        const index = draft[collection].findIndex(item => item.id === id);
        if (index < 0) fail(404, `${label} 资源不存在`);
        return draft[collection].splice(index, 1)[0]!;
      }, (resource, _draft, current) => resourceNodeIds(current, resource));
      event("success", `已删除 ${label} 资源 ${displayName(result)}`, !system && "nodeId" in result ? result.nodeId : null);
      return { status: 200, payload: { inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
    }

    return { preview, create: (body: Body) => save(body), update: (id: string, body: Body) => save(body, id), remove };
  }

  const pipes = operations("pipeProtocols", "Pipe");
  const statics = operations("staticProtocols", "Static");
  const directs = operations("directProtocols", "Direct");
  const kernels = operations("kernelProtocols", "Kernel");
  return {
    async getSystemProtocolContext(kind, resourceId) {
      const current = await store.read();
      const items = kind === "directs" ? current.directProtocols : current.kernelProtocols;
      const resource = items.find(item => item.id === resourceId) ?? null;
      return { status: 200, payload: { inventoryRevision: store.revisionOf(current), resource } };
    },
    previewSystemProtocol(kind, body, signal) {
      // System editors can submit an expired review while asking for its replacement.
      const protocol = kind === "directs" ? directs : kernels;
      return protocol.preview({ ...body, mode: undefined, previewId: undefined }, signal);
    },
    createDirect: directs.create, updateDirect: directs.update, deleteDirect: directs.remove,
    createKernel: kernels.create, updateKernel: kernels.update, deleteKernel: kernels.remove,
    previewPipe: pipes.preview, createPipe: pipes.create, updatePipe: pipes.update, deletePipe: pipes.remove,
    previewStatic: statics.preview, createStatic: statics.create, updateStatic: statics.update, deleteStatic: statics.remove,
  };
}
