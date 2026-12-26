import { isDeepStrictEqual } from "node:util";
import type { SourcePolicyManualPlan } from "../packages/contracts/src/api.js";
import type { Inventory, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import type { MutationService } from "./application-contracts.js";
import {
  assertAgentRuleBudget, MAX_MANAGED_IP_RULES, prepareSourcePolicyEgress, renderSourcePolicyEgress, sourcePolicyForNode, sourcePolicyGatewayConflicts,
  sourcePolicyManagedRulesForNode, sourcePolicyManualPlan, type SourcePolicyGatewayConflict,
} from "./bird-source-policy.js";
import { validateInventory } from "./bird.js";
import { commitResourceChange, previewResourceChange, resourceDraft, resourceReceipt } from "./resource-change.js";
import { ResourceReviews } from "./resource-review.js";
import { fail } from "./errors.js";
import { putResource } from "./inventory-domain.js";
import { assertInventoryRevision, previewHash } from "./preview-cache.js";
import { resourceNodeIds } from "./resource-impact.js";
import type { ResourceOperations } from "./resource-operations.js";

type Operations = Pick<MutationService,
  "getSourcePolicyPlan" | "getSourcePolicyContext" | "previewSourcePolicy" |
  "createSourcePolicy" | "updateSourcePolicy" | "deleteSourcePolicy"
>;

function activeOn(state: Inventory, nodeId: string) {
  return state.sourcePolicies.filter(item => item.enabled && resourceAppliesToNode(item, nodeId));
}

function validateRuleChange(before: Inventory, after: Inventory, previous: SourcePolicyEgress | null, next: SourcePolicyEgress | null) {
  for (const node of after.nodes) {
    if (node.transport !== "agent") continue;
    if (!(previous && resourceAppliesToNode(previous, node.id)) && !(next && resourceAppliesToNode(next, node.id))) continue;
    const desired = sourcePolicyManagedRulesForNode(activeOn(after, node.id), node);
    if (desired.length <= MAX_MANAGED_IP_RULES) continue;
    const existing = sourcePolicyManagedRulesForNode(activeOn(before, node.id), node);
    if (!isDeepStrictEqual(existing, desired)) assertAgentRuleBudget(node, desired.length);
  }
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
      state.sourcePolicies,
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
  validateRuleChange(before, state, previous, resource);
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
  const { store, makeId, mutateResources, event } = operations;
  const sourcePreviews = new ResourceReviews({ label: "源地址出口", staleCode: "SOURCE_POLICY_PREVIEW_STALE", requireRevision: true });
  async function prepareSourceCandidate(body: Record<string, unknown>, resourceId?: string, planning = false) {
    const current = await store.read();
    const revision = store.revisionOf(current);
    const review = sourcePreviews.open(planning && body.mode === "plan" ? { ...body, mode: undefined } : body, revision, resourceId);
    const previous = resourceId ? current.sourcePolicies.find(item => item.id === resourceId) ?? null : null;
    if (resourceId && !previous) fail(404, "源地址出口映射不存在");
    const id = resourceId ?? review?.id ?? makeId("source_policy");
    if (!resourceId && current.sourcePolicies.some(item => item.id === id)) {
      fail(409, "源地址出口映射已存在，请重新加载", "STATE_CONFLICT");
    }
    const resource = prepareSourcePolicyEgress({ ...body, id }, previous, current.sourcePolicies, makeId, current.kernelProtocols);
    review?.verify(resource.id, previewHash(resource));
    return { current, previous, resource, revision, review };
  }

  async function save(body: Record<string, unknown>, id?: string) {
    const prepared = await prepareSourceCandidate(body, id);
    const { resource, previous } = prepared;
    const { state, deployment } = await commitResourceChange(operations, "sourcePolicies", prepared,
      (before, draft) => validateCandidate(before, draft, resource, previous));
    const applied = state.sourcePolicies.find(item => item.id === resource.id) ?? resource;
    const manualPlans = sourcePolicyPlans(state, applied, previous, previous ? "update" : "create");
    event("success", `已${previous ? "更新" : "添加"}源地址出口映射 ${applied.label}`);
    return {
      status: previous ? 200 : 201,
      payload: { resource: applied, ...resourceReceipt(operations, state, deployment), manualPlans },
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
      const candidate = resourceDraft(current, "sourcePolicies");
      putResource(candidate.sourcePolicies, resource);
      const inventory = validateCandidate(current, candidate, resource, previous);
      const manualPlans = sourcePolicyPlans(inventory, resource, previous, previous ? "update" : "create");
      // Automatic sketches never stage configuration or apply system rules.
      if (body.mode === "plan") return { status: 200, payload: { resource, inventoryRevision: revision, manualPlans } };
      const { valid, configs } = await previewResourceChange(operations, "sourcePolicies", current, inventory, prepared, { signal });
      const ticket = sourcePreviews.issue(valid, resource.id, revision, previewHash(resource), undefined);
      return { status: 200, payload: { ...ticket, resource, configs, manualPlans } };
    },

    createSourcePolicy: body => save(body),
    updateSourcePolicy: (id, body) => save(body, id),

    async deleteSourcePolicy(resourceId, body = {}) {
      const { state, result: resource, deployment } = await mutateResources((draft, before) => {
        assertInventoryRevision(body, store.revisionOf(before), "源地址出口");
        const index = draft.sourcePolicies.findIndex(item => item.id === resourceId);
        if (index < 0) fail(404, "源地址出口映射不存在");
        const removed = draft.sourcePolicies.splice(index, 1)[0]!;
        validateRuleChange(before, draft, removed, null);
        return removed;
      }, (item, _draft, before) => resourceNodeIds(before, item));
      const manualPlans = sourcePolicyPlans(state, null, resource, "delete");
      event("warning", `已删除源地址出口映射 ${resource.label}；请完成待办的系统规则清理`);
      return { status: 200, payload: { ...resourceReceipt(operations, state, deployment), manualPlans } };
    },
  };
}
