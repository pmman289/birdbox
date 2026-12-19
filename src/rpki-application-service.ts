import type { Inventory, RpkiSource } from "../packages/contracts/src/inventory.js";
import { resourceSingleNodeId } from "../packages/contracts/src/resource-scope.js";
import type { MutationService } from "./application-contracts.js";
import { normalizeRPKI, rpkiReferences } from "./bird-rpki.js";
import { validateInventory } from "./bird.js";
import { enabledResourceProbe, resourcePreview } from "./config-preflight.js";
import { fail } from "./errors.js";
import { putResource } from "./inventory-domain.js";
import { resolveSubmittedSecrets } from "./inventory-redaction.js";
import { assertInventoryRevision, PreviewCache, previewHash } from "./preview-cache.js";
import { resourceChangeNodeIds, resourceNodeIds } from "./resource-impact.js";
import type { ResourceOperations } from "./resource-operations.js";

type Operations = Pick<MutationService,
  "getRpkiContext" | "previewRpki" | "createRpki" | "updateRpki" | "deleteRpki"
>;

// The same BIRD symbol may have independent providers on different nodes.
// Use the editor's scope-aware references when a symbol is being withdrawn.
function checkReferences(current: Inventory, previous: RpkiSource, next?: RpkiSource) {
  const kept = new Set([next?.name, next?.roa4Table, next?.roa6Table]);
  if ([previous.name, previous.roa4Table, previous.roa6Table].every(name => !name || kept.has(name))) return;
  for (const reference of rpkiReferences(current, previous)) {
    for (const symbol of reference.symbols) {
      if (!kept.has(symbol)) fail(409, `请先更新引用 RPKI 符号 ${symbol} 的策略`);
    }
  }
}

export function createRpkiApplicationService(operations: ResourceOperations): Operations {
  const { store, makeId, mutateResources, assertPrepared, previewConfigs, checkDisabled, event, events } = operations;
  const rpkiPreviews = new PreviewCache<{ resource: RpkiSource }>();
  function prepareRpki(current: Inventory, body: Record<string, unknown>, resourceId?: string) {
    assertInventoryRevision(body, store.revisionOf(current), "RPKI");
    const previous = resourceId ? current.rpki.find(item => item.id === resourceId) : undefined;
    if (resourceId && !previous) fail(404, "RPKI 资源不存在");
    const token = rpkiPreviews.get(body.previewId);
    if (body.mode !== undefined && body.mode !== "apply") fail(400, "RPKI 保存模式不合法");
    if ((body.mode === "apply" || body.previewId !== undefined) && (!token || body.inventoryRevision !== token.revision || body.candidateHash !== token.hash)) fail(409, "预检已失效，请重新预检当前 RPKI 草稿", "RPKI_PREVIEW_STALE");
    if (token && token.revision !== store.revisionOf(current)) fail(409, "RPKI 库存已变化，请加载最新版本并对比", "STATE_CONFLICT");
    const id = resourceId ?? token?.resource.id ?? makeId("rpki");
    if (!resourceId && current.rpki.some(item => item.id === id)) fail(409, "RPKI 资源已存在，请重新加载", "STATE_CONFLICT");
    const input = { ...previous, ...resolveSubmittedSecrets(body, token?.resource ?? previous), ...(Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds") ? { nodeIds: body.nodeId } : {}), id };
    const resource = normalizeRPKI(input);
    if (token && (token.resource.id !== id || previewHash(resource) !== token.hash)) fail(409, "RPKI 草稿已变化，请重新预检", "RPKI_PREVIEW_STALE");
    if (previous) checkReferences(current, previous, resource);
    return { previous, resource, revision: store.revisionOf(current) };
  }

  async function save(body: Record<string, unknown>, id?: string) {
    const { resource, previous, revision } = prepareRpki(await store.read(), body, id);
    const { state, deployment } = await mutateResources(async (draft, before) => {
      assertPrepared(revision, before);
      putResource(draft.rpki, resource);
      if (!resource.enabled) await checkDisabled(validateInventory(draft), "rpki", resource.id);
      return resourceChangeNodeIds(before, previous ?? resource, resource);
    }, scope => scope);
    event("success", `已${previous ? "更新" : "添加"} RPKI 资源 ${resource.name}`, resourceSingleNodeId(resource));
    return {
      status: previous ? 200 : 201,
      payload: { resource, inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() },
    };
  }

  return {
    async getRpkiContext(resourceId) {
      const current = await store.read();
      const resource = current.rpki.find(item => item.id === resourceId) ?? null;
      return { status: 200, payload: { resource, inventoryRevision: store.revisionOf(current), references: resource ? rpkiReferences(current, resource) : [] } };
    },

    async previewRpki(body, signal) {
      const current = await store.read();
      const { previous, resource, revision } = prepareRpki(current, body, body.id ? String(body.id) : undefined);
      const candidate = structuredClone(current);
      putResource(candidate.rpki, resource);
      const inventory = validateInventory(candidate);
      const affected = previous ? resourceChangeNodeIds(inventory, previous, resource) : resourceNodeIds(inventory, resource);
      const probeInventory = enabledResourceProbe(inventory, "rpki", resource.id);
      const configs = (await previewConfigs(current, inventory, affected, { signal, probe: probeInventory, style: "compact" })).map(resourcePreview);
      const valid = configs.length > 0 && configs.every(item => item.validation.ok);
      const candidateHash = previewHash(resource);
      const previewId = rpkiPreviews.issue(valid ? { resource, hash: candidateHash, revision } : null);
      return { status: 200, payload: { valid, previewId, candidateHash, resource, inventoryRevision: revision, references: rpkiReferences(inventory, resource), configs } };
    },

    createRpki: body => save(body),
    updateRpki: (id, body) => save(body, id),

    async deleteRpki(resourceId, body = {}) {
      const { state, result: resource, deployment } = await mutateResources((draft, before) => {
        assertInventoryRevision(body, store.revisionOf(before), "RPKI");
        const index = draft.rpki.findIndex(item => item.id === resourceId);
        const target = draft.rpki[index];
        if (!target) fail(404, "RPKI 资源不存在");
        checkReferences(before, target);
        draft.rpki.splice(index, 1);
        return target;
      }, (item, _draft, before) => resourceNodeIds(before, item));
      event("success", `已删除 RPKI 资源 ${resource.name}`, resourceSingleNodeId(resource));
      return { status: 200, payload: { inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
    },
  };
}
