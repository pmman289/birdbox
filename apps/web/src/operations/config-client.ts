import {
  historyPinLimit, historyRetention, routingSections, type BirdChangePlan, type BirdChangeReceipt, type BirdChangeReview,
  type BirdConfigContext, type BirdFileReport, type BirdHistory, type BirdSnapshot, type RoutingSection,
} from "../../../../packages/contracts/src/bird-history.js";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import { api } from "../shared/api-client";
import { object, positiveInteger, text } from "../shared/receipt-shapes";
import { endpoint, sameTarget, validTicket, type BirdTarget } from "./bird-client";

const historyPath = "/api/bird/history";
export const fileStatus = { match: "一致", different: "内容不同", missing: "缺失", unreadable: "不可读" };
export const includeStatus = { included: "已引用", invalid: "引用异常", legacy: "整文件托管" };

export async function readFiles(target: BirdTarget, signal: AbortSignal) {
  const report = await api<BirdFileReport>(endpoint(target.node.id) + "/files", { signal, timeoutMs: 50_000 });
  sameTarget(report, target);
  if (!text(report.checkedAt) || !Number.isFinite(Date.parse(report.checkedAt))
      || !Object.hasOwn(includeStatus, report.include) || ((report.include === "legacy") !== (target.node.deploymentMode === "legacy"))
      || !Array.isArray(report.files) || report.files[0]?.name !== "main"
      || (target.node.deploymentMode === "include" && report.files[0].path !== target.node.generatedConfigPath)
      || !report.files.every(row => text(row?.name) && text(row.path) && Object.hasOwn(fileStatus, row.status))
      || new Set(report.files.map(row => row.name)).size !== report.files.length
      || report.matched !== (report.include !== "invalid" && report.files.every(row => row.status === "match"))) {
    throw new Error("文件核对结果不完整，请重新核对。");
  }
  return report;
}

export async function readConfig(target: BirdTarget, signal: AbortSignal, sourceRevision?: number) {
  const query = sourceRevision ? "?revision=" + sourceRevision : "";
  const data = await api<BirdConfigContext>(endpoint(target.node.id) + "/config" + query, { signal });
  sameTarget(data, target);
  const change = data.comparison;
  if (sourceRevision && (!change || typeof change.changed !== "boolean" || typeof change.unified !== "string"
      || ![change.added, change.removed].every(value => Number.isSafeInteger(value) && value >= 0))) {
    throw new Error("缺少历史差异，请重新选择版本。");
  }
  if (data.sourceRevision !== sourceRevision || !text(data.filePath) || typeof data.config !== "string"
      || data.extension?.nodeId !== target.node.id || ![data.extension.preamble, data.extension.epilogue, data.extension.bfdBody]
        .every(value => typeof value === "string") || !Array.isArray(data.resources)
      || !data.resources.every(row => text(row?.name) && typeof row.config === "string")
      || new Set(data.resources.map(row => row.name)).size !== data.resources.length) {
    throw new Error("受管配置不完整，请重新加载。");
  }
  return data;
}

function sections(value: unknown): value is RoutingSection[] {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(key => typeof key === "string" && Object.hasOwn(routingSections, key));
}

function validSnapshot(entry: BirdSnapshot) {
  return positiveInteger(entry?.revision) && Number.isSafeInteger(entry.nodeCount) && entry.nodeCount >= 0
    && text(entry.savedAt) && Number.isFinite(Date.parse(entry.savedAt)) && sections(entry.sections)
    && (entry.scopeChanged === undefined || entry.scopeChanged === true)
    && (entry.label === null || text(entry.label));
}

function checkedHistory(data: BirdHistory, revision: number) {
  if (data?.inventoryRevision !== revision) throw new Error("历史版本已变化，请刷新库存。");
  if (!Array.isArray(data.entries) || data.entries.length > historyRetention || !data.entries.every(validSnapshot)
      || data.entries.some(item => item.revision > revision) || data.entries.filter(item => item.label).length > historyPinLimit
      || new Set(data.entries.map(item => item.revision)).size !== data.entries.length) throw new Error("历史记录不完整，请重新加载。");
  return data;
}

export async function readHistory(revision: number, signal: AbortSignal) {
  return checkedHistory(await api<BirdHistory>(historyPath, { signal }), revision);
}

export async function saveLabel(inventoryRevision: number, revision: number, previous: string | null, label: string | null) {
  const data = await api<BirdHistory>(historyPath + "/label", {
    method: "POST", body: JSON.stringify({ inventoryRevision, revision, previous, label }),
  });
  return checkedHistory(data, inventoryRevision);
}

function changePath(plan: BirdChangePlan) {
  return plan.action === "restore" ? historyPath + "/restore" : endpoint(plan.nodeId!) + "/config";
}

export function checkReview(plan: BirdChangePlan, nodes: ManagedNode[], review: BirdChangeReview) {
  const scope = review?.affectedNodeIds;
  const names = new Map(nodes.map(node => [node.id, node.name]));
  if (!review || !validTicket(review) || typeof review.valid !== "boolean" || review.action !== plan.action
      || review.inventoryRevision !== plan.inventoryRevision || review.nodeId !== plan.nodeId
      || review.sourceRevision !== plan.sourceRevision || !sections(review.sections)
      || !Array.isArray(scope) || !scope.every(id => names.has(id)) || new Set(scope).size !== scope.length
      || (plan.nodeId && (scope.length !== 1 || scope[0] !== plan.nodeId))
      || !Array.isArray(review.rulesNodeIds) || !review.rulesNodeIds.every(id => scope.includes(id))
      || !Array.isArray(review.manualRules) || (plan.action !== "restore" && review.manualRules.length !== 0)
      || !review.manualRules.every(item => item && typeof item.nodeId === "string" && typeof item.nodeName === "string"
        && typeof item.resourceLabel === "string" && (item.action === "apply" || item.action === "cleanup")
        && (item.blockedReason === null || typeof item.blockedReason === "string"))
      || !Array.isArray(review.configs) || review.configs.length !== scope.length
      || !review.configs.every((item, i) => item?.nodeId === scope[i] && names.get(item.nodeId) === item.nodeName
        && typeof item.config === "string" && typeof item.diff === "string" && typeof item.checked === "boolean"
        && [item.added, item.removed].every(n => Number.isSafeInteger(n) && n >= 0)
        && typeof item.validation?.ok === "boolean" && typeof item.validation.stdout === "string" && typeof item.validation.stderr === "string"
        && (item.checked || (plan.action === "restore" && review.rulesNodeIds.includes(item.nodeId))))
      || review.valid !== review.configs.every(item => item.validation.ok)) {
    throw new Error("无法确认配置预检的目标与结果，未开放提交。请刷新后重新预检。");
  }
  return review;
}

export async function previewChange(plan: BirdChangePlan, nodes: ManagedNode[], signal: AbortSignal) {
  const data = await api<BirdChangeReview>(changePath(plan) + "/preview", {
    method: "POST", body: JSON.stringify(plan), signal, mutationWait: false, timeoutMs: 300_000,
  });
  return checkReview(plan, nodes, data);
}

export function applyChange(plan: BirdChangePlan, review: BirdChangeReview) {
  const { previewId, candidateHash, affectedNodeIds } = review;
  return api<BirdChangeReceipt>(changePath(plan), {
    method: "POST", body: JSON.stringify({ ...plan, previewId, candidateHash }),
    verifyReceipt: value => {
      if (!object(value) || !object(value.deployment) || !Array.isArray(value.manualRules)
        || value.manualRules.length !== review.manualRules.length
        || !value.manualRules.every((item, index) => {
          const expected = review.manualRules[index];
          return object(item) && expected && expected.nodeId === item.nodeId && expected.action === item.action
            && expected.resourceLabel === item.resourceLabel && expected.nodeName === item.nodeName && expected.blockedReason === item.blockedReason;
        })) return false;
      const ids = value.deployment.nodeIds;
      return Array.isArray(ids) && ids.length === affectedNodeIds.length && affectedNodeIds.every(id => ids.includes(id));
    },
  });
}
