import { ref } from "vue";
import type { PolicyResource, ResourceMutationResponse } from "@birdbox/contracts/api";
import { api, ApiError } from "../shared/api-client";
import type { usePolicyReview } from "./use-policy-review";

type Review = ReturnType<typeof usePolicyReview>;
type Request = { path: string; method: "POST" | "PUT" | "DELETE"; body: string };
type Mutation = ResourceMutationResponse<PolicyResource>;
interface ChangeOptions {
  review: Review;
  onError: (cause: unknown) => void;
  onSuccess: (method: Request["method"], result: Mutation, resource: PolicyResource) => Promise<void>;
  write?: (request: Request) => Promise<Mutation>;
}

export function usePolicyChanges({ review, onError, onSuccess, write }: ChangeOptions) {
  const pending = ref(false);
  const perform = write ?? (({ path, method, body }) => api<Mutation>(path, { method, body }));

  function failure(cause: unknown, candidateId: string, method: Request["method"]) {
    review.invalidate();
    review.editorError.value = cause instanceof Error ? cause.message : "操作失败，草稿已保留";
    if (cause instanceof ApiError) {
      if (cause.code === "STATE_CONFLICT" || cause.committed || cause.unknownOutcome) review.conflict.value = true;
      if (cause.committed || cause.unknownOutcome) review.reconciliationId.value = candidateId;
      if (cause.unknownOutcome) {
        review.editorError.value = method === "DELETE"
          ? "尚未收到删除结果，资源可能已删除。请加载最新版本核对结果。"
          : "尚未收到应用结果，配置可能已生效。请加载最新版本核对结果，再决定采用已保存配置或保留草稿重新预检。";
      }
    }
    onError(cause);
  }

  async function submit(operation: "apply" | "remove") {
    const signal = review.signal();
    if (!signal || pending.value || !review.ready() || review.previewPending.value) return;
    const id = review.editingId.value;
    const candidate = review.preview.value;
    const resource = operation === "remove" ? review.initialResource.value : candidate?.resource;
    if (!resource || (id && resource.id !== id)) return;
    const inventoryRevision = review.inventoryRevision.value;
    let payload;
    if (operation === "remove") {
      if (!id) return;
      payload = { inventoryRevision };
    } else {
      if (!candidate?.valid || candidate.inventoryRevision !== inventoryRevision || review.removalBlocked.value) return;
      payload = { ...resource, mode: "apply", previewId: candidate.previewId, candidateHash: candidate.candidateHash, inventoryRevision };
    }
    const path = "/api/" + review.collection.value + (id ? "/" + encodeURIComponent(id) : "");
    const method = operation === "remove" ? "DELETE" : id ? "PUT" : "POST";
    pending.value = true;
    review.editorError.value = "";
    try {
      let result: Mutation;
      try {
        result = await perform({ path, method, body: JSON.stringify(payload) });
      } catch (cause) {
        if (!signal.aborted) failure(cause, resource.id, method);
        return;
      }
      // A dashboard refresh failure cannot undo an acknowledged mutation.
      if (!signal.aborted) await onSuccess(method, result, resource);
    } finally {
      pending.value = false;
    }
  }

  return { pending, submit };
}
