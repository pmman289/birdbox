import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { OspfPreviewResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import { projectOspfReview, type ExpectedOspfReview, type NodeDiff } from "./preview-state";

type PreviewTicket = Pick<OspfPreviewResponse, "previewId" | "candidateHash">;
interface OspfPreviewOptions {
  active: () => boolean;
  ready: () => boolean;
  pending: () => boolean;
  revision: () => number | null;
  serialize: () => string;
  expected: () => ExpectedOspfReview;
}

// Rendering is a debounced read. Validation is explicit and can take longer.
// They share one request slot, so a delayed render can never replace a review.
export function useOspfPreview({ active, ready, pending, serialize, revision, expected }: OspfPreviewOptions) {
  const draft = computed(serialize);
  const configs = shallowRef<Record<string, string>>({});
  const previewDiffByNode = shallowRef<Record<string, NodeDiff>>({});
  const previewError = ref("");
  const previewLoading = ref(false);
  const ticket = shallowRef<{ body: string; value: PreviewTicket } | null>(null);
  const reviewed = computed(() => ticket.value?.body === draft.value ? ticket.value.value : null);
  const previewValidated = computed(() => !!reviewed.value);
  let current: AbortController | null = null;
  let timer: number | null = null;

  function cancel(): void {
    current?.abort();
    current = null;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    previewLoading.value = false;
  }

  function invalidatePreview(): void {
    cancel();
    ticket.value = null;
    configs.value = {};
    previewDiffByNode.value = {};
    previewError.value = "";
  }

  function scheduleDraftPreview(): void {
    if (!active() || !ready() || pending() || reviewed.value) return;
    cancel();
    previewLoading.value = true;
    timer = window.setTimeout(() => {
      timer = null;
      void render();
    }, 300);
  }

  async function render(): Promise<void> {
    const body = draft.value;
    const controller = new AbortController();
    current = controller;
    try {
      const result = await api<{ configs: Array<{ nodeId: string; config: string }> }>("/api/ospf/render", {
        method: "POST", body, mutationWait: false, timeoutMs: 20_000, signal: controller.signal,
      });
      if (controller.signal.aborted || body !== draft.value) return;
      configs.value = Object.fromEntries(result.configs.map(item => [item.nodeId, item.config]));
      previewError.value = "";
    } catch (error) {
      if (!controller.signal.aborted) previewError.value = error instanceof Error ? error.message : "配置预览生成失败";
    } finally {
      if (current === controller) {
        previewLoading.value = false;
        current = null;
      }
    }
  }

  async function validate(): Promise<OspfPreviewResponse | null> {
    invalidatePreview();
    if (!active() || !ready()) return null;
    const body = draft.value;
    const scope = expected();
    const controller = new AbortController();
    current = controller;
    try {
      const result = await api<OspfPreviewResponse>("/api/ospf/preview", {
        method: "POST", body, mutationWait: false, signal: controller.signal,
      });
      if (controller.signal.aborted || body !== draft.value || !active()) return null;
      const next = projectOspfReview(result, revision(), scope);
      configs.value = next.configs;
      previewDiffByNode.value = next.diffs;
      previewError.value = next.error;
      if (!next.error) ticket.value = { body, value: { previewId: result.previewId, candidateHash: result.candidateHash } };
      return result;
    } catch (error) {
      if (controller.signal.aborted) return null;
      throw error;
    } finally {
      if (current === controller) current = null;
    }
  }

  watch([draft, ready], () => {
    invalidatePreview();
    scheduleDraftPreview();
  }, { immediate: true });
  watch([active, pending], ([visible, busy]) => {
    if (!visible || (busy && previewLoading.value)) cancel();
    else if (!previewError.value && !Object.keys(configs.value).length) scheduleDraftPreview();
  });
  onBeforeUnmount(cancel);
  return {
    configs, reviewed, previewValidated, previewDiffByNode, previewError, previewLoading,
    validate, invalidatePreview, scheduleDraftPreview,
  };
}
