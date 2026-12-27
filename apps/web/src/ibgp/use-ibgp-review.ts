import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";

import type { IbgpDomainPreviewResponse } from "@birdbox/contracts/api";
import type { BgpSession, IbgpDomain } from "@birdbox/contracts/inventory";
import { api, ApiError } from "../shared/api-client";
import { configuredDomain, configuredSessions, ibgpFormKey } from "./domain-draft";
import { completeReview, type ReviewInput } from "./review-evidence";

type Revision = number | null | undefined;
interface ReviewOptions {
  active: () => boolean;
  blocked: () => boolean;
  draft: () => IbgpDomain | null;
  selectedId: () => string | null;
  removed?: () => ReadonlySet<string>;
  revision: () => Revision;
  sessions: () => Record<string, BgpSession>;
  stored: (id: string) => IbgpDomain | undefined;
  conflict: () => void;
  read?: (body: string, signal: AbortSignal) => Promise<IbgpDomainPreviewResponse>;
}

// A failed node check is useful even when no ticket was issued. Keep only
// well-formed diagnostics and never expose a partial candidate for approval.
function failedReview(response: IbgpDomainPreviewResponse): IbgpDomainPreviewResponse {
  const configs = Array.isArray(response.configs) ? response.configs.filter(item =>
    typeof item?.nodeName === "string" && typeof item.nodeId === "string"
    && typeof item.validation?.ok === "boolean" && typeof item.diff === "string"
    && typeof item.validation.stderr === "string" && typeof item.validation.stdout === "string") : [];
  const sides = Array.isArray(response.sides) ? response.sides.filter(item => item?.session?.id
    && typeof item.validation?.ok === "boolean" && typeof item.config === "string") : [];
  return { ...response, valid: false, configs, sides, affectedNodeIds: configs.map(item => item.nodeId) };
}

/** Keep normalized candidates separate from live input, including passwords.
 * The reviewed content includes session edits and the inventory baseline.
 * Canvas positions have an independent write lifecycle. */
export function useIbgpReview(options: ReviewOptions) {
  const pending = ref(false);
  const error = ref("");
  const result = shallowRef<{ signature: string; response: IbgpDomainPreviewResponse } | null>(null);
  const configured = computed(() => {
    const domain = options.draft();
    return domain ? configuredDomain(domain, options.stored(domain.id), options.removed?.()) : null;
  });
  const input = computed<ReviewInput | null>(() => {
    const domain = configured.value;
    if (!domain) return null;
    return {
      domain, revision: options.revision(), sessions: configuredSessions(domain, options.sessions()),
      previousIds: options.stored(domain.id)?.members.map(member => member.nodeId) ?? [],
    };
  });
  const signature = computed(() => {
    if (!input.value) return null;
    const { domain: { layout: _layout, ...domain }, ...fields } = input.value;
    return JSON.stringify([options.selectedId(), domain, fields]);
  });
  const formKey = computed(() => input.value ? ibgpFormKey(input.value.domain, input.value.sessions) : "");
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
    const request = input.value;
    const key = signature.value;
    if (!request || !key || !options.active() || options.blocked()) return;
    invalidate();
    lastKey = key;
    const controller = new AbortController();
    current = controller;
    pending.value = true;
    const id = options.selectedId();
    const stale = () => controller.signal.aborted || key !== signature.value || !options.active() || options.blocked();
    try {
      const response = await read(JSON.stringify({
        ...request.domain, sessionUpdates: request.sessions, inventoryRevision: request.revision,
      }), controller.signal);
      if (stale()) return;
      if ((!id || request.domain.id === id) && completeReview(request, response)) {
        result.value = { signature: key, response };
      } else {
        error.value = response?.valid === false
          ? "iBGP 预检失败，请核对节点检查结果。"
          : "缺少当前草稿的完整预检凭据，或成员、双端会话与检查结果不一致，请重新预检。";
        if (response && response.inventoryRevision === request.revision
          && (!id || response.domain?.id === id)
          && (response.valid === false || response.configs?.some?.(item => item?.validation?.ok === false))) {
          result.value = { signature: key, response: failedReview(response) };
        }
      }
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
  return { configured, formKey, reviewed, accepted, pending, error, sides, run, cancel, invalidate };
}
