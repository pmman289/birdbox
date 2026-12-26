import {
  defineReferences,
  policyResourceReferences,
  type DefineReference,
} from "../packages/contracts/src/define-references.js";
import type { PolicyCollection, PolicyDefine } from "../packages/contracts/src/inventory.js";
import { resourceSingleNodeId } from "../packages/contracts/src/resource-scope.js";
import type { MutationService } from "./application-contracts.js";
import { normalizeDefine } from "./bird-policy-resources.js";
import { validateInventory } from "./bird.js";
import { enabledResourceProbe, resourcePreview } from "./config-preflight.js";
import { fail } from "./errors.js";
import {
  findPolicyResource,
  normalizePolicyResource,
  policyResources,
  putResource,
  resourceReferencesSymbol,
} from "./inventory-domain.js";
import { normalizeIrrResolveRequest, type resolveIrrAsSet, type IrrResolveRequest } from "./irr-as-set.js";
import { assertInventoryRevision, PreviewCache, previewHash } from "./preview-cache.js";
import { resourceChangeNodeIds, resourceNodeIds } from "./resource-impact.js";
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
  resolveIrr: typeof resolveIrrAsSet,
): Operations {
  const { store, makeId, mutateResources, assertPrepared, previewConfigs, checkDisabled, event, events } = operations;

  const definePreviews = new PreviewCache<{ resource: PolicyDefine }>(100);
  const defineHash = (resource: PolicyDefine): string =>
    previewHash(resource.type === "expression" ? resource : { ...resource, sync: undefined });
  async function prepareDefine(body: Record<string, unknown>, resourceId?: string, signal?: AbortSignal) {
    const current = await store.read();
    assertInventoryRevision(body, store.revisionOf(current), "Define");
    const previous = resourceId ? current.defines.find((item) => item.id === resourceId) : null;
    if (resourceId && !previous) fail(404, "Define 不存在");
    const token = definePreviews.get(body.previewId);
    if (body.mode !== undefined && body.mode !== "apply") fail(400, "Define 保存模式不合法");
    if ((body.mode === "apply" || body.previewId !== undefined) && !token)
      fail(409, "预检已失效，请重新预检当前草稿", "DEFINE_PREVIEW_STALE");
    if (token && token.revision !== store.revisionOf(current))
      fail(409, "库存已变化，请加载最新版本并对比后重新预检", "STATE_CONFLICT");
    const id = resourceId ?? token?.resource.id ?? makeId("define");
    const input: Record<string, unknown> = {
      ...previous,
      ...body,
      ...(Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds") ? { nodeIds: body.nodeId } : {}),
      id,
    };
    let resource: PolicyDefine;
    if (token) {
      resource = normalizeDefine({
        ...input,
        ...(token.resource.type !== "expression" ? { sync: token.resource.sync } : {}),
      });
      if (
        token.resource.id !== id ||
        defineHash(resource) !== token.hash ||
        (body.candidateHash !== undefined && body.candidateHash !== token.hash)
      )
        fail(409, "Define 草稿已变化，请重新预检", "DEFINE_PREVIEW_STALE");
      resource = structuredClone(token.resource);
    } else if (
      input.type !== "expression" &&
      (input.entrySource as { kind?: string } | undefined)?.kind === "irr-as-set"
    ) {
      // Validate settings before doing network I/O. Never accept client-owned sync metadata.
      const seed = normalizeDefine({
        ...input,
        entries: [input.type === "cidr6" ? "2001:db8::/32" : "192.0.2.0/24"],
        sync: {},
      });
      const reusable =
        body.refreshSnapshot !== true &&
        previous &&
        previous.type !== "expression" &&
        previous.entrySource.kind === "irr-as-set" &&
        previous.type === seed.type &&
        JSON.stringify(normalizeIrrResolveRequest(irrRequest(previous as unknown as Record<string, unknown>))) ===
          JSON.stringify(normalizeIrrResolveRequest(irrRequest(input)));
      const materialized = reusable
        ? { entries: previous.entries, sync: previous.sync }
        : await materializeIrrBody(input, signal);
      resource = normalizeDefine({ ...input, entries: materialized.entries, sync: materialized.sync });
      if (
        reusable &&
        resource.type !== "expression" &&
        resource.entrySource.kind === "irr-as-set" &&
        previous.entrySource.kind === "irr-as-set" &&
        resource.entrySource.refreshIntervalSeconds !== previous.entrySource.refreshIntervalSeconds
      ) {
        resource.sync.nextRefreshAt = new Date(
          Date.now() + resource.entrySource.refreshIntervalSeconds * 1000,
        ).toISOString();
      }
    } else resource = normalizeDefine(input);
    if (
      previous &&
      resource.name !== previous.name &&
      resourceReferencesSymbol(current, previous.name, previous.id, previous)
    )
      fail(409, `请先更新引用 Define ${previous.name} 的资源`);
    return { current, previous, resource, revision: store.revisionOf(current) };
  }

  type PolicySourceKind = "functions" | "filters";
  const policyPreviews = new PreviewCache<{ kind: PolicySourceKind; resourceId: string }>();
  async function preparePolicy(kind: PolicySourceKind, body: Record<string, unknown>, resourceId?: string) {
    const current = await store.read();
    assertInventoryRevision(body, store.revisionOf(current), "策略");
    const previous = resourceId ? policyResources(current, kind).find((item) => item.id === resourceId) : null;
    if (resourceId && !previous) fail(404, "策略资源不存在");
    const token = policyPreviews.get(body.previewId);
    if (body.mode !== undefined && body.mode !== "apply") fail(400, "策略保存模式不合法");
    if (
      (body.mode === "apply" || body.previewId !== undefined) &&
      (!token || token.kind !== kind || body.candidateHash !== token.hash || body.inventoryRevision !== token.revision)
    )
      fail(409, "策略预检已失效，请重新预检当前草稿", "POLICY_PREVIEW_STALE");
    if (token && token.revision !== store.revisionOf(current))
      fail(409, "策略库存已变化，请对比后重新预检", "STATE_CONFLICT");
    const id = resourceId ?? token?.resourceId ?? makeId(kind === "functions" ? "function" : "filter");
    const input = {
      ...previous,
      ...body,
      ...(Object.hasOwn(body, "nodeId") && !Object.hasOwn(body, "nodeIds") ? { nodeIds: body.nodeId } : {}),
      id,
    };
    const resource = normalizePolicyResource(kind, input);
    if (token && (token.resourceId !== id || previewHash(resource) !== token.hash))
      fail(409, "策略草稿已变化，请重新预检", "POLICY_PREVIEW_STALE");
    if (
      previous &&
      resource.name !== previous.name &&
      resourceReferencesSymbol(current, previous.name, previous.id, previous)
    )
      fail(409, "请先更新引用该策略名称的资源");
    return { current, previous, resource, revision: store.revisionOf(current) };
  }

  function irrRequest(body: Record<string, unknown>): IrrResolveRequest {
    const entrySource =
      body.entrySource && typeof body.entrySource === "object" && !Array.isArray(body.entrySource)
        ? (body.entrySource as Record<string, unknown>)
        : body;
    return {
      family: String(body.type) === "cidr6" || Number(body.family) === 6 ? 6 : 4,
      asSet: String(entrySource.asSet ?? ""),
      server: String(entrySource.server ?? "rr.ntt.net"),
      databases: Array.isArray(entrySource.databases)
        ? entrySource.databases.map(String)
        : String(entrySource.databases ?? "").split(","),
      prefixLimit: Number(entrySource.prefixLimit ?? 10_000),
      allowMoreSpecific: entrySource.allowMoreSpecific === true,
    };
  }

  async function materializeIrrBody(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const source =
      body.entrySource && typeof body.entrySource === "object" && !Array.isArray(body.entrySource)
        ? (body.entrySource as Record<string, unknown>)
        : null;
    if (source?.kind !== "irr-as-set") return body;
    const result = await resolveIrr(irrRequest(body), undefined, signal);
    const now = new Date();
    const interval = Number(source.refreshIntervalSeconds ?? 86400);
    return {
      ...body,
      entries: result.entries,
      sync: {
        status: "ready",
        lastAttemptAt: now.toISOString(),
        lastSuccessAt: now.toISOString(),
        nextRefreshAt: new Date(now.getTime() + interval * 1000).toISOString(),
        error: null,
        contentHash: result.contentHash,
      },
    };
  }

  async function savePolicy(collection: PolicyCollection, body: Record<string, unknown>, resourceId?: string) {
    const prepared =
      collection === "defines"
        ? await prepareDefine(body, resourceId)
        : await preparePolicy(collection, body, resourceId);
    const { resource, previous, revision } = prepared;
    const kind = policyNames[collection];
    const { state, deployment } = await mutateResources(
      async (draft, before) => {
        assertPrepared(revision, before);
        const resources = policyResources(draft, collection);
        if (!previous && resources.some((item) => item.id === resource.id)) {
          fail(409, `${kind} 已存在，请重新加载`, "STATE_CONFLICT");
        }
        putResource(resources, resource);
        if (!resource.enabled) await checkDisabled(validateInventory(draft), collection, resource.id);
        return resourceChangeNodeIds(before, previous ?? resource, resource);
      },
      (scope) => scope,
    );
    event("success", `${previous ? "已更新" : "已添加"} ${kind} ${resource.name}`, resourceSingleNodeId(resource));
    return { status: previous ? 200 : 201, payload: { resource, inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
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
          references: resource ? policyResourceReferences(current, resource, kind) : [],
        },
      };
    },
    async previewPolicy(kind, body, signal) {
      const prepared = await preparePolicy(kind, body, body.id ? String(body.id) : undefined);
      const { current, previous, resource, revision } = prepared;
      const candidate = structuredClone(current);
      putResource(policyResources(candidate, kind), resource);
      const inventory = validateInventory(candidate);
      const enabledProbe = enabledResourceProbe(inventory, kind, resource.id);
      const affected = previous
        ? resourceChangeNodeIds(inventory, previous, resource)
        : resourceNodeIds(inventory, resource);
      const configs = (await previewConfigs(current, inventory, affected, { signal, probe: enabledProbe })).map(
        resourcePreview,
      );
      const valid = configs.length > 0 && configs.every((item) => item.validation.ok);
      const candidateHash = previewHash(resource);
      const previewId = policyPreviews.issue(
        valid ? { kind, resourceId: resource.id, hash: candidateHash, revision } : null,
      );
      return {
        status: 200,
        payload: {
          valid,
          resource,
          inventoryRevision: revision,
          previewId,
          candidateHash,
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
          references: resource ? defineReferences(current, resource) : [],
        },
      };
    },

    async previewDefine(body, signal) {
      const prepared = await prepareDefine(body, body.id ? String(body.id) : undefined, signal);
      assertPrepared(prepared.revision, await store.read());
      const { current, previous, resource, revision } = prepared;
      const candidate = structuredClone(current);
      putResource(candidate.defines, resource);
      const inventory = validateInventory(candidate);
      const affected = previous
        ? resourceChangeNodeIds(inventory, previous, resource)
        : resourceNodeIds(inventory, resource);
      const probeInventory = enabledResourceProbe(inventory, "defines", resource.id);
      const configs = (
        await previewConfigs(current, inventory, affected, { signal, probe: probeInventory, style: "compact" })
      ).map(resourcePreview);
      const oldEntries = new Set(previous && previous.type !== "expression" ? previous.entries : []);
      const newEntries = new Set(resource.type !== "expression" ? resource.entries : []);
      const added = [...newEntries].filter((entry) => !oldEntries.has(entry)),
        removed = [...oldEntries].filter((entry) => !newEntries.has(entry));
      const valid = configs.length > 0 && configs.every((item) => item.validation.ok);
      const candidateHash = defineHash(resource);
      const previewId = definePreviews.issue(valid ? { resource, hash: candidateHash, revision } : null);
      return {
        status: 200,
        payload: {
          valid,
          previewId,
          candidateHash,
          resource,
          inventoryRevision: revision,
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
      const { state, result, deployment } = await mutateResources(
        async (draft, before) => {
          assertInventoryRevision(body, store.revisionOf(before), kind);
          const resources = policyResources(draft, collection);
          const index = resources.findIndex((item) => item.id === resourceId);
          const current = resources[index];
          if (!current) fail(404, `${kind} 不存在`);
          const targetIndex = index + (direction === "up" ? -1 : 1);
          const target = resources[targetIndex];
          if (!target) return { resource: current, scope: [] };
          resources[index] = target;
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
          inventory: state,
          inventoryRevision: store.revisionOf(state),
          deployment,
          events: events(),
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
      return { status: 200, payload: { inventory: state, inventoryRevision: store.revisionOf(state), deployment, events: events() } };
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
