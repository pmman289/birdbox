import { onScopeDispose, shallowRef, type Ref } from "vue";
import type {
  DeploymentReport, IbgpDomainListResponse, IbgpDomainMutationResponse, IbgpDomainPreviewResponse,
} from "@birdbox/contracts/api";
import type { IbgpDomain } from "@birdbox/contracts/inventory";
import { positiveInteger } from "../shared/receipt-shapes";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";
import { needsReconciliation, reconcileDomain } from "../shared/reconcile-write";
import { deleteIbgpPrompt } from "./domain-comparison";
import { matchesCommittedReview } from "./review-evidence";
import { memberLayout } from "./domain-draft";
import type { useIbgpDomainList } from "./use-ibgp-domain-list";
import type { useIbgpReview } from "./use-ibgp-review";

const base = "/api/ibgp-domains";
const domainPath = (id: string) => base + "/" + encodeURIComponent(id);

interface ChangeOptions {
  saving: Ref<boolean>;
  state: ReturnType<typeof useIbgpDomainList>;
  review: ReturnType<typeof useIbgpReview>;
  draft: () => IbgpDomain | null;
  selectedId: () => string | null;
  blocked: () => boolean;
  dirty: () => boolean;
  accept: (response: IbgpDomainListResponse, selectedId?: string) => void;
  saveLayout: () => Promise<void>;
  close: () => void;
  changed: () => void;
}

export function ibgpApplyRequest(
  selectedId: string | null, candidate: IbgpDomainPreviewResponse, positions: IbgpDomain["layout"],
) {
  const { domain, sessions, inventoryRevision, previewId, candidateHash } = candidate;
  if (!candidate.valid || !previewId || !candidateHash || (selectedId && selectedId !== domain.id)) {
    throw new Error("配置已变化，请重新预检");
  }
  const layout = memberLayout(positions, domain.members);
  return {
    path: selectedId ? domainPath(selectedId) : base,
    method: selectedId ? "PUT" : "POST",
    payload: { ...domain, layout, sessionUpdates: sessions, inventoryRevision, mode: "apply", previewId, candidateHash },
    saveExtraPositions: !selectedId && Object.keys(positions).length > Object.keys(layout).length,
  };
}

export function useIbgpChanges(options: ChangeOptions) {
  const { state, review, saving } = options;
  const deploymentResult = shallowRef<DeploymentReport | null>(null);
  const lifetime = new AbortController();
  onScopeDispose(() => lifetime.abort());

  function blocked() {
    return !positiveInteger(state.inventoryRevision.value) || saving.value || state.conflict.value || state.loading.value || lifetime.signal.aborted || options.blocked();
  }

  function fail(cause: unknown, message: string) {
    state.error.value = cause instanceof Error ? cause.message : message;
    if (cause instanceof ApiError && cause.data && typeof cause.data === "object" && "deployment" in cause.data) {
      deploymentResult.value = (cause.data as { deployment?: DeploymentReport }).deployment ?? null;
    }
    if (cause instanceof ApiError && cause.code === "STATE_CONFLICT") state.conflict.value = true;
    if (cause instanceof ApiError && cause.code === "IBGP_PREVIEW_STALE") review.invalidate();
  }

  async function recover(cause: unknown, id: string, candidate?: IbgpDomainPreviewResponse) {
    if (!needsReconciliation(cause)) return null;
    const saved = await reconcileDomain<IbgpDomainListResponse>(
      base, id, candidate?.inventoryRevision ?? state.inventoryRevision.value,
      candidate ? { kind: "apply", previewId: candidate.previewId } : { kind: "delete" }, lifetime.signal,
    );
    if (lifetime.signal.aborted) return null;
    if (saved && (!candidate || matchesCommittedReview(candidate, saved.inventory))) {
      dispatchToast(cause.committed ? cause.message : candidate
        ? "已确认服务端 iBGP 配置与预检一致，请查看节点运行态" : "已确认服务端不再包含该 iBGP 域");
      return saved;
    }
    // Preserve the stable candidate ID for comparison if a create response
    // and the controller's ticket cache are both unavailable.
    const draft = options.draft();
    if (candidate && !options.selectedId() && draft) draft.id = candidate.domain.id;
    state.conflict.value = true;
    return null;
  }

  async function apply() {
    const draft = options.draft();
    const candidate = review.accepted.value;
    if (blocked() || !draft || !candidate || candidate.inventoryRevision !== state.inventoryRevision.value) return;
    const selected = options.selectedId();
    if (selected && !options.dirty() && !candidate.affectedNodeIds.length) return;
    const positions = draft.layout;
    const { path, method, payload, saveExtraPositions } = ibgpApplyRequest(selected, candidate, positions);
    saving.value = true;
    state.error.value = "";
    deploymentResult.value = null;
    try {
      let saved: IbgpDomainListResponse;
      let report: DeploymentReport | undefined;
      try {
        const response = await api<IbgpDomainMutationResponse & { domain: IbgpDomain }>(path, {
          method, body: JSON.stringify(payload),
        });
        if (lifetime.signal.aborted) return;
        if (!matchesCommittedReview(candidate, response.inventory)) {
          throw new ApiError("应用回执缺少与预检一致的域或双端会话，请加载最新版本核对。", { unknownOutcome: true });
        }
        const byId = new Map(state.domains.value.map(item => [item.id, item]));
        byId.set(response.domain.id, response.domain);
        saved = { ...response, domains: [...byId.values()] };
        report = response.deployment;
      } catch (cause) {
        if (lifetime.signal.aborted) return;
        const recovered = await recover(cause, candidate.domain.id, candidate);
        if (lifetime.signal.aborted) return;
        if (!recovered) return fail(cause, "保存 iBGP 域失败");
        saved = recovered;
      }
      options.accept(saved, candidate.domain.id);
      const next = options.draft();
      if (next && options.selectedId() === candidate.domain.id) {
        next.layout = { ...positions, ...next.layout };
        if (saveExtraPositions) void options.saveLayout();
      }
      deploymentResult.value = report ?? null;
      options.changed();
    } finally {
      saving.value = false;
      if (!lifetime.signal.aborted) options.close();
    }
  }

  async function remove() {
    const id = options.selectedId();
    const savedDomain = state.domains.value.find(item => item.id === id);
    if (blocked() || !id || !savedDomain || !window.confirm(deleteIbgpPrompt(savedDomain, options.dirty()))) return;
    saving.value = true;
    state.error.value = "";
    deploymentResult.value = null;
    try {
      let saved: IbgpDomainListResponse;
      try {
        const response = await api<IbgpDomainMutationResponse>(domainPath(id), {
          method: "DELETE", body: JSON.stringify({ inventoryRevision: state.inventoryRevision.value }),
        });
        if (lifetime.signal.aborted) return;
        saved = { ...response, domains: state.domains.value.filter(domain => domain.id !== id) };
      } catch (cause) {
        if (lifetime.signal.aborted) return;
        const recovered = await recover(cause, id);
        if (lifetime.signal.aborted) return;
        if (!recovered) return fail(cause, "删除 iBGP 域失败");
        saved = recovered;
      }
      options.accept(saved);
      options.changed();
    } finally {
      saving.value = false;
    }
  }

  return { apply, remove, deploymentResult };
}
