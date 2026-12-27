import type { DeploymentReport, SourcePolicyRuntimeResponse } from "@birdbox/contracts/api";
import { ApiError } from "./api-client";
import { object, text } from "./receipt-shapes";

type Result = NonNullable<DeploymentReport["nodeResults"]>[number];
export interface FailureDetails {
  requestId: string | null;
  restored: boolean;
  rows: Array<{ id: string; name: string; status: string; config?: string; rules?: string }>;
}

function classify(item: Result | undefined, uncertain: boolean, attempted: boolean) {
  const unknown = { status: "结果未知，需核实", verified: false };
  if (!item || uncertain || item.status === "unknown") return unknown;
  const noWrite = item.write === undefined || item.write === "not_started";
  const unconfirmed = [item.configRollback, item.rulesRollback].some(value => value !== undefined && value !== "confirmed");
  if (item.status === "rolled_back") {
    if (!attempted || unconfirmed || item.write === "not_started" || item.phase === "preflight") {
      return { status: "回滚结果待核实", verified: false };
    }
    return { status: item.write === "confirmed" ? "已应用，已回滚" : "已回滚", verified: true };
  }
  if (!noWrite || item.configRollback !== undefined || item.rulesRollback !== undefined) return unknown;
  if (item.status === "not_attempted") {
    return { status: item.preflight === "passed" ? "仅预检通过，未执行" : "未执行", verified: true };
  }
  if (item.status === "failed") {
    if (item.phase === "preflight") return { status: "预检失败，未写入", verified: true };
    if (item.write === "not_started" || item.code === "APPLY_NOT_STARTED") return { status: "节点拒绝，未写入", verified: true };
    return { status: "应用失败，写入状态待核实", verified: false };
  }
  return unknown;
}

/** Only display the bounded operational facts, never RPC output or the candidate. */
export function deploymentFailure(cause: unknown): FailureDetails | null {
  if (!(cause instanceof ApiError) || cause.committed || !object(cause.data)) return null;
  const report = cause.data.deployment;
  if (!object(report) || report.applied !== false || !Array.isArray(report.nodeIds)
    || !report.nodeIds.length || !report.nodeIds.every(text)) return null;
  const names = new Map<string, string>();
  for (const node of Array.isArray(report.nodes) ? report.nodes : []) {
    if (object(node) && text(node.id) && text(node.name)) names.set(node.id, node.name);
  }
  const results = new Map<string, Result | undefined>();
  for (const item of Array.isArray(report.nodeResults) ? report.nodeResults : []) {
    if (object(item) && text(item.nodeId)) results.set(item.nodeId, results.has(item.nodeId) ? undefined : item as Result);
  }
  const ids = [...new Set<string>(report.nodeIds)];
  const complete = ids.length === report.nodeIds.length && results.size === ids.length
    && Array.isArray(report.nodeResults) && report.nodeResults.length === ids.length;
  const rollback = object(report.rollback) ? report.rollback : {};
  const facts = ids.map(id => {
    const item = results.get(id);
    return { id, item, ...classify(item, cause.unknownOutcome, rollback.attempted === true) };
  });
  const restored = complete && rollback.succeeded === true && !rollback.error
    && facts.some(fact => fact.item?.status === "rolled_back") && facts.every(fact => fact.verified);
  const outcome = (value?: string) => !value ? undefined : value === "confirmed" && !cause.unknownOutcome ? "已确认" : "待核实";
  const rows = facts.map(({ id, item, status }) => ({
    id, name: names.get(id) || id, status, config: outcome(item?.configRollback), rules: outcome(item?.rulesRollback),
  }));
  return { requestId: cause.requestId, rows, restored };
}

export function ruleObservations(resourceId: string, data: SourcePolicyRuntimeResponse) {
  if (data.resourceId !== resourceId || !Array.isArray(data.nodes)) throw new Error("运行态与资源不匹配");
  const results = new Map<string, string>();
  for (const { nodeId, rules, lastCheckedAt } of data.nodes) {
    if (!text(nodeId) || results.has(nodeId)) throw new Error("节点范围无法核实");
    if (!rules || rules.error !== null || !Number.isSafeInteger(rules.installed) || rules.installed === null
      || !Number.isSafeInteger(rules.expected) || rules.expected < 0 || rules.installed < 0
      || !Array.isArray(rules.missing) || !Array.isArray(rules.unexpected) || !Number.isFinite(Date.parse(lastCheckedAt))) {
      results.set(nodeId, "规则状态无法核实");
      continue;
    }
    const match = rules.installed === rules.expected && !rules.missing.length && !rules.unexpected.length;
    const persistence = rules.persistence === "ready" ? "快照就绪" : rules.persistence === "manual" ? "手工维护" : "快照待核实";
    results.set(nodeId, `${match ? "规则匹配" : "规则有差异"} ${rules.installed} / ${rules.expected} · 缺少 ${rules.missing.length} · 额外 ${rules.unexpected.length} · ${persistence} · ${new Date(lastCheckedAt).toLocaleTimeString()}`);
  }
  return results;
}
