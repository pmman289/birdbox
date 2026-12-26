import type { Inventory, RpkiSource } from "../packages/contracts/src/inventory.js";
import { resourceSingleNodeId } from "../packages/contracts/src/resource-scope.js";
import type { MutationService } from "./application-contracts.js";
import { normalizeRPKI, rpkiReferences } from "./bird-rpki.js";
import { validateInventory } from "./bird.js";
import { commitResourceChange, previewResourceChange, resourceDraft, resourceReceipt } from "./resource-change.js";
import { ResourceReviews } from "./resource-review.js";
import { fail } from "./errors.js";
import { putResource } from "./inventory-domain.js";
import { resolveSubmittedSecrets } from "./inventory-redaction.js";
import { assertInventoryRevision, previewHash } from "./preview-cache.js";
import { editorScopeNodes, resourceNodeIds } from "./resource-impact.js";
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
  const { store, makeId, mutateResources, event } = operations;
  const rpkiPreviews = new ResourceReviews<RpkiSource>({ label: "RPKI", staleCode: "RPKI_PREVIEW_STALE", requireRevision: true });
  function prepareRpki(current: Inventory, body: Record<string, unknown>, resourceId?: string) {
    const revision = store.revisionOf(current);
    const review = rpkiPreviews.open(body, revision, resourceId);
    const previous = resourceId ? current.rpki.find(item => item.id === resourceId) : undefined;
    if (resourceId && !previous) fail(404, "RPKI 资源不存在");
    const id = resourceId ?? review?.id ?? makeId("rpki");
    if (!resourceId && current.rpki.some(item => item.id === id)) fail(409, "RPKI 资源已存在，请重新加载", "STATE_CONFLICT");
    const input = { ...previous, ...resolveSubmittedSecrets(body, review?.data ?? previous), ...(Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds") ? { nodeIds: body.nodeId } : {}), id };
    const resource = normalizeRPKI(input);
    review?.verify(resource.id, previewHash(resource));
    if (previous) checkReferences(current, previous, resource);
    return { previous, resource, revision, review };
  }

  async function save(body: Record<string, unknown>, id?: string) {
    const prepared = prepareRpki(await store.read(), body, id);
    const { resource, previous } = prepared;
    const { state, deployment } = await commitResourceChange(operations, "rpki", prepared);
    event("success", `已${previous ? "更新" : "添加"} RPKI 资源 ${resource.name}`, resourceSingleNodeId(resource));
    return {
      status: previous ? 200 : 201,
      payload: { resource, ...resourceReceipt(operations, state, deployment) },
    };
  }

  return {
    async getRpkiContext(resourceId) {
      const current = await store.read();
      const resource = current.rpki.find(item => item.id === resourceId) ?? null;
      return { status: 200, payload: { scopeNodes: editorScopeNodes(current), resource, inventoryRevision: store.revisionOf(current), references: resource ? rpkiReferences(current, resource) : [] } };
    },

    async previewRpki(body, signal) {
      const current = await store.read();
      const prepared = prepareRpki(current, body, body.id ? String(body.id) : undefined);
      const { resource, revision } = prepared;
      const candidate = resourceDraft(current, "rpki");
      putResource(candidate.rpki, resource);
      const inventory = validateInventory(candidate);
      const { valid, configs } = await previewResourceChange(operations, "rpki", current, inventory, prepared, { signal, style: "compact" });
      const ticket = rpkiPreviews.issue(valid, resource.id, revision, previewHash(resource), resource);
      return { status: 200, payload: { ...ticket, resource, references: rpkiReferences(inventory, resource), configs } };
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
      return { status: 200, payload: resourceReceipt(operations, state, deployment) };
    },
  };
}
