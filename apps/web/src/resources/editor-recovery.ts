import { computed, shallowRef, type Ref } from "vue";
import type { EditorScopeNode } from "@birdbox/contracts/api";
import { matchesResourceScope, type ReviewScope } from "../shared/review-scope";
import { api, ApiError } from "../shared/api-client";

interface Context {
  inventoryRevision: number | null;
  resource: { id: string } | null;
  scopeNodes: EditorScopeNode[];
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** A partial response is not evidence that a resource was deleted. Keep the
 * original target until an explicit null or the expected ID is confirmed. */
export function assertEditorContext(result: Context, id: string | null, minimum: number | null = null) {
  if (!Number.isSafeInteger(result?.inventoryRevision) || Number(result.inventoryRevision) < Math.max(1, minimum ?? 1)
      || (result.resource !== null && (!id || result.resource?.id !== id))) {
    throw new Error("无法确认最新库存版本或资源编号，请重新读取。");
  }
  const nodes = result.scopeNodes;
  if (!Array.isArray(nodes) || nodes.some(node => !text(node?.id) || !text(node.name)
      || !["local", "ssh", "agent"].includes(node.transport))
      || new Set(nodes.map(node => node.id)).size !== nodes.length) {
    throw new Error("无法确认当前版本的节点范围，请重新读取。");
  }
  const saved = result.resource;
  if (saved === null) return;
  const available = new Set(nodes.map(node => node.id));
  const ids = "nodeIds" in saved ? saved.nodeIds : "nodeId" in saved ? [saved.nodeId] : undefined;
  if (ids !== null && (!Array.isArray(ids) || !ids.length || !ids.every(nodeId => text(nodeId) && available.delete(nodeId)))) {
    throw new Error("已保存的资源范围不完整或包含未知节点，请重新读取。");
  }
}

interface Preview {
  inventoryRevision: number | null;
  resource: { id: string };
  valid?: boolean;
  previewId?: string;
  candidateHash?: string;
  configs?: Array<{ nodeId: string; diff: string; config: string; validation: { ok: boolean } }>;
}

/** A failed preflight can still be inspected. Only a complete, successful
 * review of this edit may enable a write. */
export function assertReviewedResource(result: Preview, id: string | null, revision: number | null, expected: string[], desired: ReviewScope) {
  const checks = result?.configs;
  const seen = new Set<string>();
  const complete = Array.isArray(checks) && checks.every(check => {
    if (!text(check?.nodeId) || seen.has(check.nodeId) || typeof check.diff !== "string"
        || typeof check.config !== "string" || typeof check.validation?.ok !== "boolean") return false;
    seen.add(check.nodeId);
    return true;
  });
  if (!complete || typeof result.valid !== "boolean" || !text(result.resource?.id) || (id && result.resource.id !== id)
      || !matchesResourceScope(desired, result.resource)
      || !Number.isSafeInteger(revision) || Number(revision) < 1 || result.inventoryRevision !== revision
      || (result.valid && (!text(result.previewId) || !text(result.candidateHash)
        || !checks.length || !checks.every(check => check.validation.ok)
        || seen.size !== new Set(expected).size || expected.some(node => !seen.has(node))))) {
    throw new Error("缺少当前版本的完整预检凭据或节点检查结果，请重新预检。");
  }
}

export function describeSavedScope(nodes: EditorScopeNode[], nodeIds: string[] | null): string {
  const byId = new Map(nodes.map(node => [node.id, node.name]));
  const ids = nodeIds ?? nodes.map(node => node.id);
  const labels = ids.map(id => byId.get(id) && byId.get(id) !== id ? `${byId.get(id)}（${id}）` : id);
  return `${ids.length} 个节点${labels.length ? " · " + labels.join("、") : ""}`;
}

interface Target {
  id: string | null;
  outcome: "unknown" | "committed" | "conflict";
}

/** Keep the identity reserved by preflight until the operator compares the
 * current inventory. Do not switch a new draft to PUT until that read confirms
 * the resource exists. An error during comparison must retain the same ID. */
export function useEditorRecovery<T extends Context>(collection: () => string, editingId: Ref<string | null>) {
  const target = shallowRef<Target | null>(null);
  const comparison = shallowRef<T | null>(null);
  const conflict = computed(() => target.value !== null);
  const status = computed(() => {
    const pending = target.value;
    if (!pending || pending.outcome === "conflict") return "";
    const reason = pending.outcome === "committed" ? "已提交，清理尚未完成" : "提交结果待核对";
    return reason + (pending.id ? `。请核对资源 ${pending.id} 的最新配置。` : "。请核对最新库存。");
  });

  function clear() {
    comparison.value = null;
    target.value = null;
  }

  function record(error: unknown, candidateId?: string) {
    if (target.value || !(error instanceof ApiError)) return;
    if (!error.unknownOutcome && !error.committed && error.code !== "STATE_CONFLICT") return;
    target.value = {
      id: editingId.value ?? candidateId ?? null,
      outcome: error.committed ? "committed" : error.unknownOutcome ? "unknown" : "conflict",
    };
    comparison.value = null;
  }

  async function read(signal?: AbortSignal, minimum: number | null = null): Promise<T> {
    const id = target.value?.id ?? editingId.value;
    comparison.value = null;
    const path = `/api/${collection()}/editor-context` + (id ? "?id=" + encodeURIComponent(id) : "");
    const result = await api<T>(path, { signal });
    assertEditorContext(result, id, minimum);
    return result;
  }

  function compare(context: T) {
    target.value ??= { id: editingId.value, outcome: "conflict" };
    comparison.value = context;
  }
  return { conflict, status, comparison, clear, record, read, compare };
}
