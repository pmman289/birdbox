import type { SourcePolicyManualPlan } from "../packages/contracts/src/api.js";
import type { Inventory, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import type { MutationService } from "./application-contracts.js";
import {
  prepareSourcePolicyEgress, renderSourcePolicyEgress, sourcePolicyForNode, sourcePolicyGatewayConflicts,
  sourcePolicyManagedRulesForNode, sourcePolicyManualPlan, type SourcePolicyGatewayConflict,
} from "./bird-source-policy.js";
import { validateInventory } from "./bird.js";
import { enabledResourceProbe, resourcePreview } from "./config-preflight.js";
import { fail } from "./errors.js";
import { putResource } from "./inventory-domain.js";
import { assertInventoryRevision, PreviewCache, previewHash } from "./preview-cache.js";
import { resourceChangeNodeIds, resourceNodeIds } from "./resource-impact.js";
import type { ResourceOperations } from "./resource-operations.js";

type Operations = Pick<MutationService,
  "getSourcePolicyPlan" | "getSourcePolicyContext" | "previewSourcePolicy" |
  "createSourcePolicy" | "updateSourcePolicy" | "deleteSourcePolicy"
>;

function activeOn(state: Inventory, nodeId: string) {
  return state.sourcePolicies.filter(item => item.enabled && resourceAppliesToNode(item, nodeId));
}

function sourcePolicyPlans(
  state: Inventory,
  current: SourcePolicyEgress | null,
  previous: SourcePolicyEgress | null,
  operation: SourcePolicyManualPlan["operation"],
): SourcePolicyManualPlan[] {
  return state.nodes.filter((node) =>
    (current !== null && resourceAppliesToNode(current, node.id))
    || (previous !== null && resourceAppliesToNode(previous, node.id)),
  ).map((node) => {
    const sourcePolicy = current !== null && current.enabled && resourceAppliesToNode(current, node.id) ? current : null;
    const internalDefineNames = sourcePolicy?.internalDefineIds.map((defineId) => {
      const define = state.defines.find((item) => item.id === defineId);
      if (!define || define.type !== "cidr4") fail(409, `源地址出口映射引用的 Define ${defineId} 不可用`);
      return define.name;
    }) ?? [];
    const nodeManagedRules = sourcePolicyManagedRulesForNode(
      activeOn(state, node.id),
      node,
    );
    const nodeScopedSourcePolicy = sourcePolicy ? sourcePolicyForNode(sourcePolicy, node) : null;
    return sourcePolicyManualPlan(
      node,
      current,
      previous,
      operation,
      nodeScopedSourcePolicy ? renderSourcePolicyEgress(nodeScopedSourcePolicy, internalDefineNames) : "",
      nodeManagedRules,
    );
  });
}

function conflictKey(conflict: SourcePolicyGatewayConflict): string {
  return [
    conflict.gatewayResourceId, conflict.gatewayGroupId, conflict.gateway,
    conflict.sourceResourceId, conflict.sourceGroupId, conflict.source,
  ].join("|");
}

// Compare actual addresses as well as group IDs. Historical overlaps can
// survive a rename, but cannot authorize a new gateway or an additional node.
function validateCandidate(before: Inventory, draft: Inventory, resource: SourcePolicyEgress, previous: SourcePolicyEgress | null) {
  const state = validateInventory(draft);
  for (const node of state.nodes) {
    if (!resourceAppliesToNode(resource, node.id)) continue;
    const existing = previous && resourceAppliesToNode(previous, node.id);
    if (node.transport === "ssh" && !existing) {
      fail(409, `新源地址出口映射不能选择旧 SSH 节点“${node.name}”，请先升级该节点为 Agent`);
    }
    if (!resource.enabled) continue;
    const overlaps = sourcePolicyGatewayConflicts(activeOn(state, node.id))
      .filter(item => item.gatewayResourceId === resource.id || item.sourceResourceId === resource.id);
    if (!overlaps.length) continue;
    const original = new Set(sourcePolicyGatewayConflicts(activeOn(before, node.id)).map(conflictKey));
    for (const conflict of overlaps) {
      if (original.has(conflictKey(conflict))) continue;
      fail(400, `出口地址 ${conflict.gateway} 落在源 CIDR ${conflict.source} 内（节点 ${node.id}），请拆分源 CIDR 或更换出口地址`);
    }
  }
  return state;
}

export function createSourcePolicyService(operations: ResourceOperations): Operations {
  const { store, makeId, mutateResources, assertPrepared, previewConfigs, checkDisabled, event, events } = operations;
  const sourcePreviews = new PreviewCache<{ resourceId: string }>();
  async function prepareSourceCandidate(body: Record<string, unknown>, resourceId?: string, planning = false) {
    const current = await store.read();
    assertInventoryRevision(body, store.revisionOf(current), "源地址出口");
    const previous = resourceId ? current.sourcePolicies.find(item => item.id === resourceId) ?? null : null;
    if (resourceId && !previous) fail(404, "源地址出口映射不存在");
    if (body.mode !== undefined && body.mode !== "apply" && !(planning && body.mode === "plan")) fail(400, "源地址出口保存模式不合法");
    const token = sourcePreviews.get(body.previewId);
    if ((body.mode === "apply" || body.previewId !== undefined) && (!token || token.hash !== body.candidateHash || token.revision !== body.inventoryRevision)) fail(409, "源地址出口预检已失效，请重新预检当前草稿", "SOURCE_POLICY_PREVIEW_STALE");
    if (token && token.revision !== store.revisionOf(current)) fail(409, "库存在预检后已变化，请对比后重新预检", "STATE_CONFLICT");
    const id = resourceId ?? token?.resourceId ?? makeId("source_policy");
    if (!resourceId && current.sourcePolicies.some(item => item.id === id)) {
      fail(409, "源地址出口映射已存在，请重新加载", "STATE_CONFLICT");
    }
    const resource = prepareSourcePolicyEgress({ ...body, id }, previous, current.sourcePolicies, makeId, current.kernelProtocols);
    if (token && (token.resourceId !== id || previewHash(resource) !== token.hash)) fail(409, "源地址出口草稿已变化，请重新预检", "SOURCE_POLICY_PREVIEW_STALE");
    return { current, previous, resource, revision: store.revisionOf(current) };
  }

  async function save(body: Record<string, unknown>, id?: string) {
    const { resource, previous, revision } = await prepareSourceCandidate(body, id);
    const { state, deployment } = await mutateResources(async (draft, before) => {
      assertPrepared(revision, before);
      putResource(draft.sourcePolicies, resource);
      const candidate = validateCandidate(before, draft, resource, previous);
      if (!resource.enabled) await checkDisabled(candidate, "sourcePolicies", resource.id);
      return resourceChangeNodeIds(before, previous ?? resource, resource);
    }, scope => scope);
    const applied = state.sourcePolicies.find(item => item.id === resource.id) ?? resource;
    const manualPlans = sourcePolicyPlans(state, applied, previous, previous ? "update" : "create");
    event("success", `已${previous ? "更新" : "添加"}源地址出口映射 ${applied.label}`);
    return {
      status: previous ? 200 : 201,
      payload: { resource: applied, inventory: state, inventoryRevision: store.revisionOf(state), deployment, manualPlans, events: events() },
    };
  }

  return {
    async getSourcePolicyPlan(resourceId, nodeId) {
      const state = await store.read();
      const resource = state.sourcePolicies.find((item) => item.id === resourceId);
      if (!resource) fail(404, "源地址出口映射不存在");
      const plans = sourcePolicyPlans(state, resource, resource, "reconcile");
      const plan = nodeId === null ? plans[0] : plans.find((item) => item.nodeId === nodeId);
      if (!plan) fail(404, "该节点不在源地址出口映射的下发范围内");
      return { status: 200, payload: { plan } };
    },

    async getSourcePolicyContext(resourceId) {
      const current = await store.read();
      return { status: 200, payload: { resource: resourceId ? current.sourcePolicies.find(item => item.id === resourceId) ?? null : null, inventoryRevision: store.revisionOf(current) } };
    },

    async previewSourcePolicy(body, signal) {
      const prepared = await prepareSourceCandidate(body, body.id ? String(body.id) : undefined, true);
      const { current, previous, resource, revision } = prepared;
      const candidate = structuredClone(current);
      putResource(candidate.sourcePolicies, resource);
      const inventory = validateCandidate(current, candidate, resource, previous);
      const manualPlans = sourcePolicyPlans(inventory, resource, previous, previous ? "update" : "create");
      // Automatic sketches never stage configuration or apply system rules.
      if (body.mode === "plan") return { status: 200, payload: { resource, inventoryRevision: revision, manualPlans } };
      const enabledProbe = enabledResourceProbe(inventory, "sourcePolicies", resource.id);
      const affected = previous ? resourceChangeNodeIds(inventory, previous, resource) : resourceNodeIds(inventory, resource);
      const configs = (await previewConfigs(current, inventory, affected, { signal, probe: enabledProbe })).map(resourcePreview);
      const valid = configs.length > 0 && configs.every(item => item.validation.ok);
      const candidateHash = previewHash(resource);
      const previewId = sourcePreviews.issue(valid ? { resourceId: resource.id, hash: candidateHash, revision } : null);
      return { status: 200, payload: { valid, resource, inventoryRevision: revision, previewId, candidateHash, configs, manualPlans } };
    },

    createSourcePolicy: body => save(body),
    updateSourcePolicy: (id, body) => save(body, id),

    async deleteSourcePolicy(resourceId, body = {}) {
      const { state, result: resource, deployment } = await mutateResources((draft, before) => {
        assertInventoryRevision(body, store.revisionOf(before), "源地址出口");
        const index = draft.sourcePolicies.findIndex(item => item.id === resourceId);
        if (index < 0) fail(404, "源地址出口映射不存在");
        return draft.sourcePolicies.splice(index, 1)[0]!;
      }, (item, _draft, before) => resourceNodeIds(before, item));
      const manualPlans = sourcePolicyPlans(state, null, resource, "delete");
      event("warning", `已删除源地址出口映射 ${resource.label}；请完成待办的系统规则清理`);
      return { status: 200, payload: { inventory: state, inventoryRevision: store.revisionOf(state), deployment, manualPlans, events: events() } };
    },
  };
}
