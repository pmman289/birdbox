import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import type { PolicyResource, PolicyResourceEditorContext, PolicyResourcePreviewResponse } from "@birdbox/contracts/api";
import type { PolicyCollection } from "@birdbox/contracts/inventory";

import { api, ApiError } from "../shared/api-client";
import { assertEditorContext, assertReviewedResource } from "./editor-recovery";
import { cloneReactive } from "../shared/clone-reactive";
import { draftFromResource, policyBody, signatureOfDraft, type Draft } from "./policy-draft";
import { prefixConflict, removingRemote } from "./prefix-conflict";

interface ReviewOptions {
  draft: Draft;
  onError: (reason: unknown) => void;
  readContext?: (path: string, signal: AbortSignal) => Promise<PolicyResourceEditorContext>;
  preview?: (path: string, body: string, signal: AbortSignal) => Promise<PolicyResourcePreviewResponse>;
}

function assertReferences(items: PolicyResourceEditorContext["references"]) {
  if (!Array.isArray(items) || items.some(item => !item?.id || !item.kind || !item.label
      || !(item.nodeIds === null || Array.isArray(item.nodeIds)) || !Array.isArray(item.via))) {
    throw new Error("引用信息不完整，请重新读取。");
  }
}

/** One open editor owns its draft, comparison baseline and preview ticket.
 * Context requests and candidate previews can end independently. Neither
 * may publish a result after the editor closes or switches resources. */
export function usePolicyReview(options: ReviewOptions) {
  const { draft } = options;
  const collection = ref<PolicyCollection>("defines");
  const editingId = ref<string | null>(null);
  const initialResource = shallowRef<PolicyResource | null>(null);
  const editorError = ref("");
  const conflict = ref(false);
  const reconciliationId = ref<string | null>(null);
  const inventoryRevision = ref<number | null>(null);
  const comparison = shallowRef<PolicyResourceEditorContext | null>(null);
  const scopeNodes = shallowRef<PolicyResourceEditorContext["scopeNodes"] | null>(null);
  const contextReferences = shallowRef<PolicyResourceEditorContext["references"] | null>(null);
  const contextReady = ref(false);
  const contextPending = ref(false);
  const previewPending = ref(false);
  const preview = shallowRef<PolicyResourcePreviewResponse | null>(null);
  const prefixComparison = computed(() => prefixConflict(initialResource.value, comparison.value?.resource, draft));
  const otherAdditions = shallowRef<string[]>([]);
  const remoteRemovals = computed(() => removingRemote(otherAdditions.value, preview.value?.resource));
  const removalReviewed = ref(false);
  const removalBlocked = computed(() => !!remoteRemovals.value.length && !removalReviewed.value);
  const savedSignature = ref("");
  const signature = computed(() => signatureOfDraft(collection.value, draft));
  const dirty = computed(() => signature.value !== savedSignature.value);
  const current = () => Boolean(lifetime && !lifetime.signal.aborted);
  const readContext = options.readContext ?? ((path, signal) => api<PolicyResourceEditorContext>(path, { signal }));
  const requestPreview = options.preview ?? ((path, body, signal) => api<PolicyResourcePreviewResponse>(path, {
    method: "POST", body, signal, mutationWait: false, timeoutMs: 120_000,
  }));
  let lifetime: AbortController | undefined;
  let contextRequest: AbortController | undefined;
  let previewRequest: AbortController | undefined;

  function invalidate() {
    removalReviewed.value = false;
    previewRequest?.abort();
    previewRequest = undefined;
    previewPending.value = false;
    preview.value = null;
  }

  function end() {
    otherAdditions.value = [];
    lifetime?.abort();
    lifetime = undefined;
    contextRequest?.abort();
    contextRequest = undefined;
    contextPending.value = false;
    contextReady.value = false;
    comparison.value = null;
    conflict.value = false;
    reconciliationId.value = null;
    editorError.value = "";
    scopeNodes.value = null;
    contextReferences.value = null;
    inventoryRevision.value = null;
    invalidate();
  }

  function begin(kind: PolicyCollection, resource: PolicyResource | null, defaults?: Partial<Pick<Draft, "nodeIds" | "type">>) {
    end();
    collection.value = kind;
    initialResource.value = resource && cloneReactive(resource);
    editingId.value = resource?.id ?? null;
    Object.assign(draft, draftFromResource(resource), resource ? {} : defaults);
    savedSignature.value = signature.value;
    lifetime = new AbortController();
    return lifetime.signal;
  }

  async function loadContext(compare = false) {
    if (!current()) return;
    contextRequest?.abort();
    const controller = new AbortController();
    contextRequest = controller;
    contextPending.value = true;
    contextReady.value = false;
    editorError.value = "";
    comparison.value = null;
    invalidate();
    try {
      const id = reconciliationId.value ?? editingId.value;
      const path = "/api/" + collection.value + "/editor-context" + (id ? "?id=" + encodeURIComponent(id) : "");
      const result = await readContext(path, controller.signal);
      if (controller.signal.aborted) return;
      assertEditorContext(result, id, inventoryRevision.value);
      assertReferences(result.references);
      contextReferences.value = result.references;
      scopeNodes.value = result.scopeNodes;
      if (compare || JSON.stringify(result.resource) !== JSON.stringify(initialResource.value)) {
        comparison.value = result;
        conflict.value = true;
        editorError.value = "服务端配置已变化。请对比后选择采用最新配置，或保留草稿重新预检。";
      } else {
        inventoryRevision.value = result.inventoryRevision;
        contextReady.value = true;
      }
    } catch (cause) {
      if (!controller.signal.aborted) editorError.value = cause instanceof Error ? cause.message : "读取版本失败";
    } finally {
      if (contextRequest === controller) {
        contextRequest = undefined;
        contextPending.value = false;
      }
    }
  }

  function keepDraft(merge = false) {
    if (!comparison.value || contextPending.value) return;
    const prefixes = prefixComparison.value;
    if (merge && !prefixes?.merged) return;
    const { resource, inventoryRevision: revision } = comparison.value;
    if (resource && "entries" in resource) {
      const present = new Set(resource.entries.map(entry => entry.replace(/\s+/g, "").toLowerCase()));
      otherAdditions.value = [...new Set([...otherAdditions.value, ...prefixes?.theirs ?? []])].filter(entry => present.has(entry));
    } else otherAdditions.value = [];
    if (merge) Object.assign(draft, prefixes?.merged);
    inventoryRevision.value = revision;
    if (resource) {
      // An unacknowledged create may already exist. Its stable ID becomes
      // the update target after explicit comparison.
      editingId.value = resource.id;
      savedSignature.value = signatureOfDraft(collection.value, draftFromResource(resource));
    } else if (editingId.value) {
      editingId.value = null;
      savedSignature.value = "";
    }
    initialResource.value = resource;
    reconciliationId.value = null;
    comparison.value = null;
    conflict.value = false;
    contextReady.value = true;
    editorError.value = "";
    invalidate();
  }

  function ready() {
    return current() && contextReady.value && !contextPending.value && !conflict.value;
  }

  async function inspect(refreshSnapshot: boolean) {
    if (!ready()) return;
    invalidate();
    const controller = new AbortController();
    previewRequest = controller;
    previewPending.value = true;
    editorError.value = "";
    const id = editingId.value;
    const revision = inventoryRevision.value;
    try {
      const body = {
        ...policyBody(collection.value, draft, revision),
        ...(refreshSnapshot ? { refreshSnapshot: true } : {}), ...(id ? { id } : {}),
      };
      const result = await requestPreview("/api/" + collection.value + "/preview", JSON.stringify(body), controller.signal);
      if (controller.signal.aborted || !ready()) return;
      const allIds = scopeNodes.value?.map(node => node.id) ?? [];
      const saved = initialResource.value;
      const affected = [...(saved ? saved.nodeIds ?? allIds : []), ...(draft.nodeIds ?? allIds)];
      assertReviewedResource(result, id, revision, affected, draft.nodeIds);
      assertReferences(result.references);
      preview.value = result;
      return result;
    } catch (cause) {
      if (controller.signal.aborted) return;
      editorError.value = cause instanceof Error ? cause.message : "预检失败";
      if (cause instanceof ApiError && cause.code === "STATE_CONFLICT") conflict.value = true;
      options.onError(cause);
    } finally {
      if (previewRequest === controller) {
        previewRequest = undefined;
        previewPending.value = false;
      }
    }
  }

  watch(signature, invalidate, { flush: "sync" });
  onScopeDispose(end);
  return {
    prefixComparison, otherAdditions, remoteRemovals, removalReviewed, removalBlocked,
    collection, editingId, initialResource, editorError, conflict, reconciliationId, inventoryRevision, comparison,
    scopeNodes, contextReferences, contextReady, contextPending, previewPending, preview, dirty, signature, ready,
    begin, end, loadContext, keepDraft, inspect, invalidate, signal: () => lifetime?.signal,
  };
}
