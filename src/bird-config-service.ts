import type {
  BirdChangePlan, BirdChangeReceipt, BirdChangeReview, BirdConfigContext, BirdHistory,
} from "../packages/contracts/src/bird-history.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { MutationService } from "./application-contracts.js";
import { emptyBirdExtension, hasBirdExtension, normalizeBirdExtension } from "./bird-extension.js";
import { changedSections, sameBirdTarget } from "./bird-history.js";
import { validateInventory } from "./bird-inventory.js";
import { activeConfigPath } from "./bird-normalize-common.js";
import { configBundleText, sameRenderedConfig } from "./config-bundle.js";
import { configChanges } from "./config-diff.js";
import { passedPreflight, resourcePreview } from "./config-preflight.js";
import { fail, type UnknownRecord } from "./errors.js";
import { configBundleForNode, findNode } from "./inventory-domain.js";
import { previewHash } from "./preview-cache.js";
import type { DomainOperations } from "./resource-operations.js";
import { ResourceReviews } from "./resource-review.js";
import { summarizeTask } from "./source-policy-history.js";
import { sourcePolicyChange } from "./source-policy-deployment.js";

type Service = Pick<MutationService, "getBirdConfig" | "getBirdHistory" | "labelBirdHistory" | "previewBirdConfig" | "applyBirdConfig">;

function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) fail(400, "需要有效的库存版本号");
  return value;
}

function requestPlan(nodeId: string | null, body: UnknownRecord, apply: boolean): BirdChangePlan {
  const { action } = body;
  const keys = ["action", "inventoryRevision", ...(apply ? ["previewId", "candidateHash"] : [])];
  const inventoryRevision = revision(body.inventoryRevision);
  if (nodeId === null) {
    if (action !== "restore") fail(400, "请选择配置恢复操作");
    keys.push("sourceRevision");
  } else {
    if (body.nodeId !== nodeId) fail(409, "变更目标与当前节点不一致", "STATE_CONFLICT");
    if (action !== "edit" && action !== "resync" && action !== "repair") fail(400, "请选择编辑、重新同步或离线修复");
    keys.push("nodeId");
    if (action === "edit") keys.push("extension");
  }
  if (Object.keys(body).some(key => !keys.includes(key))) fail(400, "配置变更包含无关字段");
  if (action === "restore") return { action, inventoryRevision, sourceRevision: revision(body.sourceRevision) };
  if (!nodeId) fail(400, "请选择目标节点");
  if (action === "resync" || action === "repair") return { action, inventoryRevision, nodeId };
  const extension = normalizeBirdExtension(body.extension);
  if (extension.nodeId !== nodeId) fail(409, "原生配置的节点不匹配", "STATE_CONFLICT");
  return { action: "edit", inventoryRevision, nodeId, extension };
}

function restoreNode(current: ManagedNode, source: Inventory): ManagedNode {
  const old = source.nodes.find(item => item.id === current.id);
  if (!old || !sameBirdTarget(current, old)) {
    fail(409, "历史版本与当前节点接入目标不一致，不能整版恢复。可以查看对应节点的历史配置。", "BIRD_HISTORY_SCOPE");
  }
  // Keep the current management binding and display name. These routing
  // fields affect generated sessions or reachability in a restored topology.
  return { ...current, routerId: old.routerId, igpAddress: old.igpAddress, listenPort: old.listenPort };
}

function restoreRouting(current: Inventory, source: Inventory): Inventory {
  if (source.nodes.length !== current.nodes.length) {
    fail(409, "节点数量已经发生变化，不能整版恢复。可以查看单个节点的历史配置。", "BIRD_HISTORY_SCOPE");
  }
  const nodes = current.nodes.map(node => restoreNode(node, source));
  const keepLayout = <T extends { id: string; layout?: unknown }>(old: T[], live: T[]) =>
    old.map(domain => ({ ...domain, layout: live.find(d => d.id === domain.id)?.layout ?? domain.layout }));
  return validateInventory({
    ...source, nodes, ospfLayout: current.ospfLayout,
    ibgpDomains: keepLayout(source.ibgpDomains, current.ibgpDomains),
    ospfDomains: keepLayout(source.ospfDomains, current.ospfDomains),
  });
}

async function materialize(operations: DomainOperations, current: Inventory, plan: BirdChangePlan) {
  operations.assertPrepared(plan.inventoryRevision, current);
  const { action, nodeId, extension, sourceRevision } = plan;
  let candidate = current;
  if (nodeId) findNode(current, nodeId);
  if (action === "restore") {
    candidate = restoreRouting(current, await operations.store.birdHistory.read(sourceRevision!, true));
  } else if (extension) {
    const birdExtensions = current.birdExtensions?.slice() ?? [];
    const i = birdExtensions.findIndex(item => item.nodeId === nodeId);
    if (i >= 0) birdExtensions.splice(i, 1);
    if (hasBirdExtension(extension)) birdExtensions.splice(i < 0 ? birdExtensions.length : i, 0, extension);
    candidate = validateInventory({ ...current, birdExtensions });
  }
  const sections = changedSections(current, candidate);
  const resync = action === "resync";
  const repair = action === "repair";
  if (repair && findNode(current, nodeId!).deploymentMode !== "include") fail(409, "离线修复仅支持绑定系统服务的 Include 实例", "BIRD_REPAIR_SCOPE");
  if (!sections.length && !resync && !repair) fail(409, "候选与当前配置相同，无需提交", "BIRD_CONFIG_UNCHANGED");
  const rulesNodeIds: string[] = [];
  const affectedNodeIds: string[] = [];
  for (const node of current.nodes) {
    if (nodeId && node.id !== nodeId) continue;
    const rules = sourcePolicyChange(node.id, current, candidate, resync);
    if (rules) rulesNodeIds.push(node.id);
    if (rules || resync || repair || !sameRenderedConfig(configBundleForNode(current, node),
      configBundleForNode(candidate, findNode(candidate, node.id)))) {
      affectedNodeIds.push(node.id);
    }
  }
  // SSH/Local rules live in a separate ledger. Preflight its reservations
  // and bind the review to the exact ledger version without exposing task IDs.
  const manual = action === "restore" && current.nodes.some(node => node.transport !== "agent")
    ? await operations.store.sourcePolicyTasks.prepare(current, candidate, plan.inventoryRevision) : undefined;
  const manualRules = (manual?.touched ?? []).map(task => {
    const { resourceLabel, nodeId, nodeName, action, blockedReason } = summarizeTask(task, candidate, manual!.tasks);
    return { resourceLabel, nodeId, nodeName, action, blockedReason };
  });
  const hash = previewHash([plan, candidate, affectedNodeIds, rulesNodeIds, manualRules, manual?.change?.expectedRevision]);
  return { candidate, hash, affectedNodeIds, rulesNodeIds, manualRules, sections };
}

function target(plan: BirdChangePlan) {
  return { action: plan.action, ...(plan.nodeId && { nodeId: plan.nodeId }),
    ...(plan.sourceRevision && { sourceRevision: plan.sourceRevision }) };
}

export function createBirdConfigService(operations: DomainOperations): Service {
  const { store, event } = operations;
  const reviews = new ResourceReviews({
    label: "BIRD 配置", staleCode: "BIRD_CONFIG_PREVIEW_STALE", requireRevision: true,
  });
  return {
    async getBirdConfig(nodeId, source) {
      const current = await store.read();
      const currentNode = findNode(current, nodeId);
      if (source !== undefined && (typeof source !== "string" || !/^[1-9]\d*$/.test(source))) fail(400, "历史版本号不正确");
      const sourceRevision = source ? revision(Number(source)) : undefined;
      const inventory = sourceRevision ? await store.birdHistory.read(sourceRevision) : current;
      const node = findNode(inventory, nodeId);
      const bundle = configBundleForNode(inventory, node);
      return { status: 200, payload: {
        nodeId, inventoryRevision: revision(store.revisionOf(current)), sourceRevision,
        extension: inventory.birdExtensions?.find(item => item.nodeId === nodeId) ?? emptyBirdExtension(nodeId),
        filePath: activeConfigPath(node), config: bundle.main,
        ...(sourceRevision && { comparison: configChanges(
          configBundleText(configBundleForNode(current, currentNode)), configBundleText(bundle), "unified",
        ) }),
        resources: bundle.resources.map(file => ({ name: file.relativePath, config: file.content })),
      } satisfies BirdConfigContext };
    },

    async getBirdHistory() {
      const inventoryRevision = revision(store.revisionOf(await store.read()));
      return { status: 200, payload: { inventoryRevision, entries: await store.birdHistory.list() } satisfies BirdHistory };
    },

    async labelBirdHistory(body) {
      const expected = revision(body.inventoryRevision);
      const chosen = revision(body.revision);
      const { label, previous } = body;
      if ((label !== null && typeof label !== "string") || (previous !== null && typeof previous !== "string")) {
        fail(400, "请提交版本名称及原名称");
      }
      return operations.withDeploymentLock(async () => {
        const current = await store.read();
        operations.assertPrepared(expected, current);
        const entries = await store.birdHistory.label(current, expected, chosen, label, previous);
        event("success", "已" + (label ? "保留" : "取消保留") + "路由配置版本 " + chosen);
        return { status: 200, payload: { inventoryRevision: expected, entries } satisfies BirdHistory };
      });
    },

    async previewBirdConfig(nodeId, body, signal) {
      const plan = requestPlan(nodeId, body, false);
      const current = await store.read();
      const { candidate, hash, affectedNodeIds, rulesNodeIds, manualRules, sections } = await materialize(operations, current, plan);
      const checks = await operations.previewConfigs(current, candidate, affectedNodeIds, {
        signal, force: plan.action === "resync" || plan.action === "repair", offlineRepair: plan.action === "repair", style: "unified",
      });
      const valid = passedPreflight(affectedNodeIds, checks);
      const issued = reviews.issue(valid, nodeId ?? "history", plan.inventoryRevision, hash, undefined);
      return { status: 200, payload: {
        ...issued, ...target(plan), inventoryRevision: plan.inventoryRevision, sections, affectedNodeIds, rulesNodeIds, manualRules,
        configs: checks.map(check => ({ ...resourcePreview(check), nodeName: check.nodeName })),
      } satisfies BirdChangeReview };
    },

    async applyBirdConfig(nodeId, body) {
      const plan = requestPlan(nodeId, body, true);
      const reviewed = reviews.open(body, plan.inventoryRevision, nodeId ?? "history");
      if (!reviewed) fail(409, "请先预检 BIRD 配置", "BIRD_CONFIG_PREVIEW_STALE");
      const result = await operations.mutateResources(async (draft, current) => {
        const { candidate, hash, affectedNodeIds, manualRules } = await materialize(operations, current, plan);
        reviewed.verify(nodeId ?? "history", hash);
        Object.assign(draft, candidate);
        if (!candidate.birdExtensions) delete draft.birdExtensions;
        return { affectedNodeIds, manualRules };
      }, scope => scope.affectedNodeIds, {
        resync: plan.action === "resync", offlineRepair: plan.action === "repair", assertReady: reviewed.assertActive,
      });
      reviewed.complete();
      const { state, deployment } = result;
      const inventoryRevision = revision(store.revisionOf(state));
      const label = plan.action === "restore" ? "恢复路由配置版本 " + plan.sourceRevision
        : plan.action === "edit" ? "发布 BIRD 原生配置" : plan.action === "repair" ? "离线修复受管文件（未启动服务）" : "重新同步受管配置";
      const { manualRules } = result.result;
      const note = manualRules.length ? "，另有 " + manualRules.length + " 项系统规则须手动核对" : "";
      event(manualRules.length ? "warning" : "success", "已" + label + "，库存版本 " + inventoryRevision + note, nodeId);
      return { status: 200, payload: {
        ...target(plan), inventoryRevision, deployment, manualRules, previewId: String(body.previewId),
      } satisfies BirdChangeReceipt };
    },
  };
}
