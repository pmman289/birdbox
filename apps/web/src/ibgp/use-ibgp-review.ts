import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";

import type { IbgpDomainPreviewResponse } from "@birdbox/contracts/api";
import type { BgpSession, IbgpDomain } from "@birdbox/contracts/inventory";
import { api, ApiError } from "../shared/api-client";
import { configuredDomain } from "./domain-draft";

type Revision = number | null | undefined;
interface ReviewOptions {
  active: () => boolean;
  blocked: () => boolean;
  draft: () => IbgpDomain | null;
  selectedId: () => string | null;
  revision: () => Revision;
  sessions: () => Record<string, BgpSession>;
  stored: (id: string) => IbgpDomain | undefined;
  conflict: () => void;
  read?: (body: string, signal: AbortSignal) => Promise<IbgpDomainPreviewResponse>;
}

function completeReview(response: IbgpDomainPreviewResponse, id: string | null, revision: Revision): boolean {
  if (response.inventoryRevision !== revision || !response.previewId || !response.candidateHash || !response.domain.id) return false;
  if (id && response.domain.id !== id) return false;
  const checked = new Set<string>();
  for (const item of response.configs ?? []) {
    if (item.checked === false || !item.validation.ok) return false;
    checked.add(item.nodeId);
  }
  return response.affectedNodeIds.length === checked.size && response.affectedNodeIds.every(nodeId => checked.has(nodeId));
}

/** Keep normalized candidates separate from live input, including passwords.
 * The reviewed content includes session edits and the inventory baseline.
 * Canvas positions have an independent write lifecycle. */
export function useIbgpReview(options: ReviewOptions) {
  const pending = ref(false);
  const error = ref("");
  const result = shallowRef<{ signature: string; response: IbgpDomainPreviewResponse } | null>(null);
  const signature = computed(() => {
    const domain = options.draft();
    if (!domain) return null;
    const { layout: _layout, ...fields } = domain;
    return JSON.stringify([options.selectedId(), options.revision(), fields, Object.values(options.sessions())]);
  });
  const reviewed = computed(() => result.value?.signature === signature.value ? result.value.response : null);
  const accepted = computed(() => reviewed.value?.valid ? reviewed.value : null);
  const sides = computed(() => reviewed.value?.sides ?? []);
  const read = options.read ?? ((body, signal) => api<IbgpDomainPreviewResponse>("/api/ibgp-domains/preview", {
    method: "POST", body, mutationWait: false, signal,
  }));
  let current: AbortController | null = null;
  let lastKey: string | null = null;

  function cancel() {
    current?.abort();
    current = null;
    pending.value = false;
  }

  function invalidate() {
    cancel();
    lastKey = null;
    result.value = null;
    error.value = "";
  }

  async function run() {
    const domain = options.draft();
    const key = signature.value;
    if (!domain || !key || !options.active() || options.blocked()) return;
    invalidate();
    lastKey = key;
    const controller = new AbortController();
    current = controller;
    pending.value = true;
    const id = options.selectedId();
    const revision = options.revision();
    const stale = () => controller.signal.aborted || key !== signature.value || !options.active() || options.blocked();
    try {
      const response = await read(JSON.stringify({
        ...configuredDomain(domain, options.stored(domain.id)),
        sessionUpdates: Object.values(options.sessions()), inventoryRevision: revision,
      }), controller.signal);
      if (stale()) return;
      if (response.valid && !completeReview(response, id, revision)) {
        throw new Error("缺少当前域的完整预检凭据或受影响节点检查结果，请重新预检。");
      }
      result.value = { signature: key, response };
    } catch (cause) {
      if (stale()) return;
      error.value = cause instanceof Error ? cause.message : "iBGP 两端配置预检失败";
      if (cause instanceof ApiError && cause.code === "STATE_CONFLICT") options.conflict();
    } finally {
      if (current === controller) {
        current = null;
        pending.value = false;
      }
    }
  }

  watch(signature, key => { if (key !== lastKey) invalidate(); });
  watch(options.active, active => { if (!active) invalidate(); });
  onScopeDispose(invalidate);
  return { reviewed, accepted, pending, error, sides, run, cancel, invalidate };
}
