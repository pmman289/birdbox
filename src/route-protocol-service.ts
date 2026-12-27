import { checkProtocolSteps } from "./policy-order.js";
import { isDeepStrictEqual } from "node:util";
import type { Inventory, StaticRouteAction } from "../packages/contracts/src/inventory.js";
import type { MutationService } from "./application-contracts.js";
import { normalizeDirectProtocol, normalizeKernelProtocol } from "./bird-system-protocols.js";
import { putResource } from "./inventory-domain.js";
import { resolveSubmittedSecrets, reviewedCredentials } from "./inventory-redaction.js";
import { normalizePipeProtocol } from "./bird-pipe.js";
import { normalizeStaticProtocol, validateInventory } from "./bird.js";
import { commitResourceChange, previewResourceChange, resourceDraft, resourceReceipt } from "./resource-change.js";
import { ResourceReviews } from "./resource-review.js";
import { fail } from "./errors.js";
import { assertInventoryRevision, previewHash } from "./preview-cache.js";
import { resourceChangeNodeIds, editorScopeNodes, resourceNodeIds } from "./resource-impact.js";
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
    const direct = normalizeDirectProtocol({ ...previous, ...body, id });
    const scope = body.interfaceScope;
    if (scope !== undefined && scope !== "all" && scope !== "selected") fail(400, "Direct 接口范围不合法");
    const all = direct.interfaces.length === 0 || direct.interfaces[0] === "*";
    const introducesWildcard = direct.interfaces.includes("*") && !isDeepStrictEqual(previous?.interfaces, direct.interfaces);
    // Legacy all-interface configs use [] or "*". Never interpret clearing
    // the last rule on a scoped resource as consent to widen it.
    if ((scope === "selected" && (all || introducesWildcard)) ||
      (!direct.interfaces.length && previous?.interfaces.length && previous.interfaces[0] !== "*" && scope !== "all")) {
      fail(400, "请选择接口，或明确切换到全部接口。暂时停止学习可停用资源。");
    }
    if (scope === "all" && !all) fail(400, "全部接口模式不能同时限定接口");
    putResource(draft.directProtocols, direct);
  } else if (collection === "kernelProtocols") {
    const previous = draft.kernelProtocols.find(item => item.id === id);
    const input = { ...previous, ...body, id };
    for (const [legacy, modern] of [["nodeId", "nodeIds"], ["importPolicy", "importPolicies"], ["exportPolicy", "exportPolicies"]] as const) {
      if (Object.hasOwn(body, legacy) && !Object.hasOwn(body, modern)) delete input[modern];
    }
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
  if ("importPolicy" in resource) checkProtocolSteps(resource);
  return { state, resource };
}

/** Build previews and commits from the same normalized operation. */
export function createRouteProtocolService(options: ResourceOperations): Operations {
  const { store, mutateResources, makeId, event } = options;

  function operations(collection: Collection, label: "Pipe" | "Static" | "Direct" | "Kernel") {
    const system = collection === "directProtocols" || collection === "kernelProtocols";
    const staleCode = system ? "PROTOCOL_PREVIEW_STALE" : label.toUpperCase() + "_PREVIEW_STALE";

    const previews = new ResourceReviews<unknown>({ label, staleCode, optionalHash: !system });
    const displayName = (resource: Resource) => system ? resource.label : resource.name;

    function candidate(current: Inventory, body: Body, resourceId?: string) {
      const revision = store.revisionOf(current);
      const review = previews.open(body, revision, resourceId);
      const id = resourceId ?? review?.id ?? makeId(label.toLowerCase());
      const previous = current[collection].find(item => item.id === id);
      if (resourceId && !previous) fail(404, `${label} 资源不存在`);
      if (!resourceId && previous) fail(409, "资源已存在，请重新加载", "STATE_CONFLICT");
      const input = resolveSubmittedSecrets(body, review ? review.data : previous);
      const { state, resource } = putCandidate(resourceDraft(current, collection), collection, input, id);
      review?.verify(resource.id, previewHash(resource));
      if (system && !resourceChangeNodeIds(current, previous ?? resource, resource).length) {
        fail(400, "请至少选择一个可用节点");
      }
      return { state, resource, previous, revision, review };
    }

    async function preview(body: Body, signal?: AbortSignal) {
      const current = await store.read();
      if (body.id !== undefined && (typeof body.id !== "string" || !body.id)) fail(404, `${label} 资源不存在`);
      const change = candidate(current, body, body.id);
      const { resource, state, revision } = change;
      if (collection === "kernelProtocols") await store.sourcePolicyTasks.checkKernel(state);
      const { configs, valid } = await previewResourceChange(options, collection, current, state, change, {
        signal, mainOnly: !system, style: system ? "compact" : "unified",
      });
      const ticket = previews.issue(valid, resource.id, revision, previewHash(resource), reviewedCredentials(resource));
      return { status: 200, payload: { ...ticket, resource, configs, resourceChanged: !isDeepStrictEqual(change.previous, resource) } };
    }

    async function save(body: Body, id?: string) {
      const prepared = candidate(await store.read(), body, id);
      const { state, deployment } = await commitResourceChange(options, collection, prepared);
      const { resource } = prepared;
      event("success", `已${id ? "更新" : "添加"} ${label} 资源 ${displayName(resource)}`, !system && "nodeId" in resource ? resource.nodeId : null);
      return { status: id ? 200 : 201, payload: { resource, ...resourceReceipt(options, state, deployment) } };
    }

    async function remove(id: string, body: Body = {}) {
      const { state, result, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), label);
        const index = draft[collection].findIndex(item => item.id === id);
        if (index < 0) fail(404, `${label} 资源不存在`);
        return draft[collection].splice(index, 1)[0]!;
      }, (resource, _draft, current) => resourceNodeIds(current, resource));
      event("success", `已删除 ${label} 资源 ${displayName(result)}`, !system && "nodeId" in result ? result.nodeId : null);
      return { status: 200, payload: resourceReceipt(options, state, deployment) };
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
      return { status: 200, payload: { scopeNodes: editorScopeNodes(current), inventoryRevision: store.revisionOf(current), resource } };
    },
    previewSystemProtocol(kind, body, signal) {
      // System editors can submit an expired review while asking for its replacement.
      const protocol = kind === "directs" ? directs : kernels;
      return protocol.preview({ ...body, mode: undefined, previewId: undefined, candidateHash: undefined }, signal);
    },
    createDirect: directs.create, updateDirect: directs.update, deleteDirect: directs.remove,
    createKernel: kernels.create, updateKernel: kernels.update, deleteKernel: kernels.remove,
    previewPipe: pipes.preview, createPipe: pipes.create, updatePipe: pipes.update, deletePipe: pipes.remove,
    previewStatic: statics.preview, createStatic: statics.create, updateStatic: statics.update, deleteStatic: statics.remove,
  };
}
