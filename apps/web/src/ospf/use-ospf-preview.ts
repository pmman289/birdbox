import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { OspfPreviewResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";

type PreviewTicket = Pick<OspfPreviewResponse, "previewId" | "candidateHash">;
type NodeDiff = {
  checked: boolean;
  changed: boolean;
  added: number;
  removed: number;
  valid: boolean;
  error: string;
};

interface OspfPreviewOptions {
  active: () => boolean;
  ready: () => boolean;
  pending: () => boolean;
  serialize: () => string;
}

// Rendering is a debounced read. Validation is explicit and can take longer.
// They share one request slot, so a delayed render can never replace a review.
export function useOspfPreview({ active, ready, pending, serialize }: OspfPreviewOptions) {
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
    const controller = new AbortController();
    current = controller;
    try {
      const result = await api<OspfPreviewResponse>("/api/ospf/preview", {
        method: "POST", body, mutationWait: false, signal: controller.signal,
      });
      if (controller.signal.aborted || body !== draft.value || !active()) return null;
      const items = result.configs ?? [];
      configs.value = Object.fromEntries(items.filter(item => typeof item.config === "string").map(item => [item.nodeId, item.config]));
      previewDiffByNode.value = Object.fromEntries(items.map(item => [item.nodeId, {
        checked: item.checked !== false,
        changed: item.diff?.changed === true,
        added: item.diff?.added ?? 0,
        removed: item.diff?.removed ?? 0,
        valid: item.validation?.ok !== false,
        error: item.validation?.stderr?.trim() || item.validation?.stdout?.trim() || "",
      }]));
      const { valid, previewId, candidateHash } = result;
      if (!valid) previewError.value = "部分节点预检失败，请查看逐节点结果并修正后重新预检。";
      else if (!previewId || !candidateHash) previewError.value = "服务端预检未返回应用凭证，请重新预检";
      else ticket.value = { body, value: { previewId, candidateHash } };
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
