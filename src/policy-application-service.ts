import {
  defineReferences,
  policyResourceReferences,
  type DefineReference,
} from "../packages/contracts/src/define-references.js";
import type { PolicyCollection, PolicyDefine } from "../packages/contracts/src/inventory.js";
import { resourceSingleNodeId } from "../packages/contracts/src/resource-scope.js";
import type { MutationService } from "./application-contracts.js";
import { normalizeDefine, normalizePolicyFilter, normalizePolicyFunction } from "./bird-policy-resources.js";
import { validateInventory } from "./bird.js";
import { defineHash, irrRequest, materializeDefine } from "./define-snapshot.js";
import { commitResourceChange, previewResourceChange, resourceDraft, resourceReceipt } from "./resource-change.js";
import { ResourceReviews } from "./resource-review.js";
import { resolveSubmittedSecrets, reviewedCredentials } from "./inventory-redaction.js";
import { fail, isPublicError } from "./errors.js";
import {
  findPolicyResource,
  policyResources,
  putResource,
  resourceReferencesSymbol,
} from "./inventory-domain.js";
import type { resolveIrrAsSet } from "./irr-as-set.js";
import { assertInventoryRevision, previewHash } from "./preview-cache.js";
import { editorScopeNodes, resourceNodeIds } from "./resource-impact.js";
import type { ResourceOperations } from "./resource-operations.js";

type Operations = Pick<
  MutationService,
  | "createPolicy"
  | "getPolicyContext"
  | "previewPolicy"
  | "getDefineContext"
  | "previewDefine"
  | "movePolicy"
  | "updatePolicy"
  | "deletePolicy"
  | "resolveIrrDefine"
>;
const policyNames = { defines: "Define", functions: "Function", filters: "Filter" };
const consumerNames: Record<DefineReference["kind"], string> = {
  ...policyNames,
  sessions: "会话",
  statics: "Static 资源",
  pipes: "Pipe 资源",
  kernels: "Kernel 资源",
  ospf: "OSPF 域",
  sourcePolicies: "源地址出口映射",
};

export function createPolicyApplicationService(
  operations: ResourceOperations,
  lookup: typeof resolveIrrAsSet,
): Operations {
  const { store, makeId, mutateResources, assertPrepared, checkDisabled, event } = operations;
  const resolveIrr: typeof resolveIrrAsSet = async (request, timeout, signal) => {
    try {
      return await lookup(request, timeout, signal);
    } catch (cause) {
      signal?.throwIfAborted();
      if (isPublicError(cause)) throw cause;
      fail(502, "IRR 来源查询失败，未更新快照。请检查来源可用性后重试。", "IRR_LOOKUP_FAILED");
    }
  };

  const definePreviews = new ResourceReviews<PolicyDefine>({
    label: "Define", staleCode: "DEFINE_PREVIEW_STALE", optionalHash: true, capacity: 100,
  });
  async function prepareDefine(body: Record<string, unknown>, resourceId?: string, signal?: AbortSignal) {
    const current = await store.read();
    const revision = store.revisionOf(current);
    const review = definePreviews.open(body, revision, resourceId);
    const previous = resourceId ? current.defines.find((item) => item.id === resourceId) : null;
    if (resourceId && !previous) fail(404, "Define 不存在");
    const id = resourceId ?? review?.id ?? makeId("define");
    if (!resourceId && current.defines.some(item => item.id === id)) fail(409, "Define 已存在，请重新加载", "STATE_CONFLICT");
    if (body.value && typeof body.value === "object") fail(400, "Define 表达式必须是文本或标量");
    // Only the expression is source. Avoid walking large IRR prefix arrays.
    const restored = Object.hasOwn(body, "value")
      ? resolveSubmittedSecrets({ value: body.value }, review?.data ?? previous) : {};
    const input = {
      ...previous, ...body, ...restored,
      ...(Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds") ? { nodeIds: body.nodeId } : {}),
      id,
    };
    let resource: PolicyDefine;
    if (review) {
      const normalized = normalizeDefine({ ...input, sync: review.data.type === "expression" ? undefined : review.data.sync });
      review.verify(normalized.id, defineHash(normalized));
      resource = review.data;
    } else {
      resource = await materializeDefine(input, previous, resolveIrr, signal);
    }
    if (
      previous &&
      resource.name !== previous.name &&
      resourceReferencesSymbol(current, previous.name, previous.id, previous)
    )
      fail(409, `请先更新引用 Define ${previous.name} 的资源`);
    return { current, previous, resource, revision, review };
  }

  type PolicySourceKind = "functions" | "filters";
  const policyReview = { label: "策略", staleCode: "POLICY_PREVIEW_STALE", requireRevision: true };
  const policyPreviews = {
    functions: new ResourceReviews<unknown>(policyReview),
    filters: new ResourceReviews<unknown>(policyReview),
  };
  async function preparePolicy(kind: PolicySourceKind, body: Record<string, unknown>, resourceId?: string) {
    const current = await store.read();
    const revision = store.revisionOf(current);
    const review = policyPreviews[kind].open(body, revision, resourceId);
    const resources = current[kind];
    const previous = resourceId ? resources.find(item => item.id === resourceId) : null;
    if (resourceId && !previous) fail(404, "策略资源不存在");
    const id = resourceId ?? review?.id ?? makeId(kind === "functions" ? "function" : "filter");
    if (!resourceId && resources.some(item => item.id === id)) fail(409, "策略资源已存在，请重新加载", "STATE_CONFLICT");
    const input = {
      ...previous,
      ...resolveSubmittedSecrets(body, review ? review.data : previous),
      ...(Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds") ? { nodeIds: body.nodeId } : {}),
      id,
    };
    const resource = kind === "functions" ? normalizePolicyFunction(input) : normalizePolicyFilter(input);
    review?.verify(resource.id, previewHash(resource));
    if (
      previous &&
      resource.name !== previous.name &&
      resourceReferencesSymbol(current, previous.name, previous.id, previous)
    )
      fail(409, "请先更新引用该策略名称的资源");
    return { current, previous, resource, revision, review };
  }

  async function savePolicy(collection: PolicyCollection, body: Record<string, unknown>, resourceId?: string) {
    const prepared =
      collection === "defines"
        ? await prepareDefine(body, resourceId)
        : await preparePolicy(collection, body, resourceId);
    const { resource, previous } = prepared;
    const kind = policyNames[collection];
    const { state, deployment } = await commitResourceChange(operations, collection, prepared);
    event("success", `${previous ? "已更新" : "已添加"} ${kind} ${resource.name}`, resourceSingleNodeId(resource));
    return { status: previous ? 200 : 201, payload: { resource, ...resourceReceipt(operations, state, deployment) } };
  }

  return {
    createPolicy: (collection, body) => savePolicy(collection, body),
    updatePolicy: (collection, resourceId, body) => savePolicy(collection, body, resourceId),

    async getPolicyContext(kind, resourceId) {
      const current = await store.read();
      const resource = resourceId
        ? (policyResources(current, kind).find((item) => item.id === resourceId) ?? null)
        : null;
      return {
        status: 200,
        payload: {
          resource,
          inventoryRevision: store.revisionOf(current),
          scopeNodes: editorScopeNodes(current),
          references: resource ? policyResourceReferences(current, resource, kind) : [],
        },
      };
    },
    async previewPolicy(kind, body, signal) {
      const prepared = await preparePolicy(kind, body, body.id ? String(body.id) : undefined);
      const { current, resource, revision } = prepared;
      const candidate = resourceDraft(current, kind);
      putResource(policyResources(candidate, kind), resource);
      const inventory = validateInventory(candidate);
      const { valid, configs } = await previewResourceChange(operations, kind, current, inventory, prepared, { signal });
      const ticket = policyPreviews[kind].issue(valid, resource.id, revision, previewHash(resource), reviewedCredentials(resource));
      return {
        status: 200,
        payload: {
          ...ticket, resource,
          configs,
          references: policyResourceReferences(inventory, resource, kind),
          changes: { added: [], removed: [], addedCount: 0, removedCount: 0 },
        },
      };
    },

    async getDefineContext(resourceId) {
      const current = await store.read();
      const resource = resourceId ? (current.defines.find((item) => item.id === resourceId) ?? null) : null;
      return {
        status: 200,
        payload: {
          inventoryRevision: store.revisionOf(current),
          resource,
          scopeNodes: editorScopeNodes(current),
          references: resource ? defineReferences(current, resource) : [],
        },
      };
    },

    async previewDefine(body, signal) {
      const prepared = await prepareDefine(body, body.id ? String(body.id) : undefined, signal);
      assertPrepared(prepared.revision, await store.read());
      const { current, previous, resource, revision } = prepared;
      const candidate = resourceDraft(current, "defines");
      putResource(candidate.defines, resource);
      const inventory = validateInventory(candidate);
      const { valid, configs } = await previewResourceChange(operations, "defines", current, inventory, prepared, { signal, style: "compact" });
      const oldEntries = new Set(previous && previous.type !== "expression" ? previous.entries : []);
      const newEntries = new Set(resource.type !== "expression" ? resource.entries : []);
      const added = [...newEntries].filter((entry) => !oldEntries.has(entry)),
        removed = [...oldEntries].filter((entry) => !newEntries.has(entry));
      const ticket = definePreviews.issue(valid, resource.id, revision, defineHash(resource), resource);
      return {
        status: 200,
        payload: {
          ...ticket, resource,
          references: defineReferences(inventory, resource),
          changes: {
            added: added.slice(0, 200),
            removed: removed.slice(0, 200),
            addedCount: added.length,
            removedCount: removed.length,
          },
          configs,
        },
      };
    },

    async movePolicy(collection, resourceId, direction, body = {}) {
      const kind = collection === "functions" ? "Function" : "Define";
      if (direction !== "up" && direction !== "down") fail(400, "排序方向不合法");
      const snapshot = await store.read();
      const revision = assertInventoryRevision(body, store.revisionOf(snapshot), kind);
      const items = policyResources(snapshot, collection);
      const index = items.findIndex(item => item.id === resourceId);
      const selected = items[index];
      if (!selected) fail(404, `${kind} 不存在`);
      const targetIndex = index + (direction === "up" ? -1 : 1);
      if (!items[targetIndex]) {
        const unchanged = { applied: false, nodeIds: [], nodes: [], sessions: [] };
        return { status: 200, payload: { resource: selected, ...resourceReceipt(operations, snapshot, unchanged) } };
      }
      const { state, result, deployment } = await mutateResources(
        async (draft, before) => {
          assertPrepared(revision, before);
          const resources = policyResources(draft, collection);
          const current = resources[index]!;
          resources[index] = resources[targetIndex]!;
          resources[targetIndex] = current;
          if (!current.enabled) await checkDisabled(validateInventory(draft), collection, resourceId);
          return { resource: current, scope: resourceNodeIds(before, current) };
        },
        (change) => change.scope,
      );
      const { resource } = result;
      event("success", `已调整 ${kind} ${resource.name} 的声明顺序`, resourceSingleNodeId(resource));
      return {
        status: 200,
        payload: {
          resource,
          ...resourceReceipt(operations, state, deployment),
        },
      };
    },

    async deletePolicy(collection, resourceId, body = {}) {
      const kind = policyNames[collection];
      const { state, result, deployment } = await mutateResources(
        (draft, before) => {
          assertInventoryRevision(body, store.revisionOf(before), collection === "defines" ? "Define" : "策略");
          const target = findPolicyResource(draft, collection, resourceId);
          const reference = policyResourceReferences(draft, target, collection).find((item) => !item.via.length);
          if (reference) {
            fail(409, `请先移除 ${consumerNames[reference.kind]} ${reference.label} 对 ${kind} ${target.name} 的引用`);
          }
          const resources = policyResources(draft, collection);
          resources.splice(resources.indexOf(target), 1);
          return { target, scope: resourceNodeIds(before, target) };
        },
        (change) => change.scope,
      );
      event("success", `已删除 ${kind} ${result.target.name}`, resourceSingleNodeId(result.target));
      return { status: 200, payload: resourceReceipt(operations, state, deployment) };
    },

    async resolveIrrDefine(body, signal) {
      const result = await resolveIrr(irrRequest(body), undefined, signal);
      return {
        status: 200,
        payload: { entries: result.entries, count: result.entries.length, contentHash: result.contentHash },
      };
    },
  };
}
