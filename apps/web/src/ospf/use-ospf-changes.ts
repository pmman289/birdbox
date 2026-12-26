import { onScopeDispose, ref, type Ref } from "vue";
import type { DeploymentReport, OspfDomainListResponse, OspfPreviewResponse } from "@birdbox/contracts/api";
import type { OspfDomain } from "@birdbox/contracts/inventory";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";
import { needsReconciliation, reconcileDomain } from "../shared/reconcile-write";
import { deploymentResults, type OspfApplyNode } from "./deployment-results";
import type { OspfReadback } from "./use-ospf-domain-list";
import type { NodeLayout } from "./use-ospf-layout-queue";
import type { NodeDiff } from "./preview-state";

type Ticket = Pick<OspfPreviewResponse, "previewId" | "candidateHash">;
type Draft = Pick<OspfDomain, "id" | "name" | "nodeConfigs" | "links"> & {
  layout?: NodeLayout;
  inventoryRevision?: number;
  draftSavedAt: string | null;
  useActiveCredentials?: boolean;
};
type Operation = "draft" | "apply" | "delete";
interface ChangeResult {
  domain?: { id: string; name?: string };
  inventoryRevision: number;
  savedAt?: string;
  deployment?: DeploymentReport;
}
interface ChangeOptions {
  pending: Ref<"preview" | "draft" | "save" | null>;
  ready: () => boolean;
  draft: () => Draft;
  selectedId: () => string | null;
  active: (id: string) => boolean;
  deletionPrompt: (id: string) => string | null;
  reviewed: () => Ticket | null;
  accept: (id: string, result: Partial<ChangeResult>) => void;
  reload: (saved?: OspfDomainListResponse, preferActive?: boolean, commit?: OspfReadback) => Promise<boolean>;
  refreshDashboard: () => Promise<unknown>;
  onError: (error: unknown) => string;
}

/** A saved-only draft may be updated but does not yet have an active domain.
 * Applying it for the first time must use the create endpoint. */
export function ospfChangeRequest(
  operation: Operation, draft: Draft, selectedId: string | null, active: boolean, ticket?: Ticket | null,
) {
  const base = "/api/ospf";
  const selected = selectedId ? base + "/" + encodeURIComponent(selectedId) : null;
  if (operation === "delete") {
    if (!selected) throw new Error("请选择要删除的 OSPF 域");
    return { path: selected, method: "DELETE", payload: {
      inventoryRevision: draft.inventoryRevision, draftSavedAt: draft.draftSavedAt, draftOnly: !active,
    } };
  }
  if (operation === "apply" && (!ticket?.previewId || !ticket.candidateHash)) {
    throw new Error("配置已变化，请重新预检");
  }
  const target = operation === "draft" || active ? selected : null;
  return { path: target ?? base, method: target ? "PUT" : "POST",
    payload: { ...draft, mode: operation, ...(operation === "apply" ? ticket : {}) } };
}

export function useOspfChanges(options: ChangeOptions) {
  const open = ref(false);
  const error = ref("");
  const completed = ref(false);
  const nodes = ref<OspfApplyNode[]>([]);
  const lifetime = new AbortController();
  const { pending } = options;
  onScopeDispose(() => lifetime.abort());

  function prepare(diffs: Record<string, NodeDiff>, names: ReadonlyMap<string, string>) {
    if (!options.reviewed() || !options.ready()) return;
    nodes.value = Object.entries(diffs)
      .filter(([, result]) => result.checked)
      .map(([nodeId, result]) => ({
        nodeId, name: names.get(nodeId) ?? nodeId, status: "ready",
        diff: result.unified, added: result.added, removed: result.removed,
      }));
    error.value = "";
    completed.value = false;
    open.value = true;
  }

  function close() {
    if (!pending.value) open.value = false;
  }

  async function reconcile(reason: unknown, operation: Operation, draft: Draft, ticket: Ticket | null) {
    if (operation === "draft" || !needsReconciliation(reason)) return false;
    const action = operation === "delete" ? { kind: "delete" as const, draftOnly: !options.active(draft.id) } : { kind: "apply" as const, previewId: ticket?.previewId };
    const saved = await reconcileDomain<OspfDomainListResponse>(
      "/api/ospf", draft.id, draft.inventoryRevision, action, lifetime.signal,
    );
    if (lifetime.signal.aborted) return true;
    if (!saved) return false;
    if (operation === "apply") options.accept(draft.id, {});
    if (!await options.reload(saved, operation === "apply")) return false;
    if (lifetime.signal.aborted) return true;
    open.value = false;
    dispatchToast(reason.committed ? reason.message : operation === "delete"
      ? "已确认服务端不再包含该 OSPF 域" : "已确认服务端 OSPF 配置与预检一致，请查看节点运行态");
    return true;
  }

  function recordFailure(operation: Operation, cause: unknown) {
    const message = options.onError(cause);
    if (operation === "apply") {
      error.value = message;
      completed.value = cause instanceof ApiError && cause.committed;
      const unknown = cause instanceof ApiError && (cause.committed || cause.unknownOutcome);
      const report = cause instanceof ApiError ? (cause.data as ChangeResult | null)?.deployment : undefined;
      nodes.value = deploymentResults(nodes.value, report, unknown ? "unknown" : "failed", message);
    }
    dispatchToast(message, "error");
  }

  async function accept(operation: Operation, id: string, result: ChangeResult) {
    if (operation !== "delete") options.accept(id, result);
    if (operation === "apply") {
      nodes.value = deploymentResults(nodes.value, result.deployment, "applied");
      completed.value = true;
      if (nodes.value.some(node => node.status !== "success")) {
        error.value = "配置已保存，部分节点尚未确认成功。请核对节点运行态与部署记录。";
      }
    }
    const verified = await options.reload(undefined, operation === "apply", {
      operation, id, inventoryRevision: result.inventoryRevision, savedAt: result.savedAt,
    });
    if (lifetime.signal.aborted) return;
    if (!verified) {
      const message = operation === "draft" ? "草稿已保存，但无法核对最新版本。已保留本地内容，请对比后继续。"
        : "操作已提交，但无法核对最新域列表。请对比后继续，勿重复提交。";
      options.onError(new ApiError(message, { code: "STATE_CONFLICT" }));
      if (operation === "apply") error.value = message;
      dispatchToast(message, "error");
      return;
    }
    if (operation !== "draft") {
      await options.refreshDashboard().catch(() => {
        if (!lifetime.signal.aborted) dispatchToast("操作已成功，请刷新节点摘要", "error");
      });
    }
    if (lifetime.signal.aborted) return;
    if (operation === "apply" && error.value) dispatchToast(error.value);
    else dispatchToast({
      apply: "OSPF 配置已保存并应用", delete: "OSPF 域已删除", draft: "OSPF 草稿已保存，尚未下发节点",
    }[operation], "success");
  }

  async function submit(operation: Operation) {
    if (pending.value || !options.ready() || lifetime.signal.aborted) return;
    const selected = options.selectedId();
    const draft = options.draft();
    const ticket = options.reviewed();
    if (operation === "delete") {
      const prompt = selected && options.deletionPrompt(selected);
      if (!prompt || !window.confirm(prompt)) return;
    }
    if (operation === "apply") {
      if (!open.value || completed.value) return;
      if (!ticket) {
        close();
        dispatchToast("配置已变化，请重新预检", "error");
        return;
      }
      error.value = "";
      nodes.value = nodes.value.map(node => ({ ...node, status: "applying", detail: undefined }));
    }
    pending.value = operation === "draft" ? "draft" : "save";
    try {
      let response: ChangeResult;
      try {
        const request = ospfChangeRequest(operation, draft, selected, options.active(draft.id), ticket);
        response = await api<ChangeResult>(request.path, { method: request.method, body: JSON.stringify(request.payload) });
      } catch (cause) {
        if (lifetime.signal.aborted || await reconcile(cause, operation, draft, ticket)) return;
        recordFailure(operation, cause);
        return;
      }
      if (!lifetime.signal.aborted) await accept(operation, draft.id, response);
    } finally {
      pending.value = null;
    }
  }

  return { open, error, nodes, completed, prepare, close,
    saveDraft: () => submit("draft"), apply: () => submit("apply"), remove: () => submit("delete") };
}
