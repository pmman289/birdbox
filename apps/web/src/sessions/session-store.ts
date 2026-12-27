import { computed, ref, shallowRef, watch } from "vue";

import type { SessionMutationRequest } from "@birdbox/contracts/api";

import { useDashboardStore } from "../dashboard/dashboard-store";
import { sameSession, sessionSource, type SessionSource } from "./session-context";
import { createSessionDraft, toSessionMutationRequest, type SessionDraft } from "./session-draft";

const { dashboard, selectionLock } = useDashboardStore();
const draft = ref<SessionDraft | null>(null);
const savedSignature = ref<string | null>(null);
const savedSource = shallowRef<SessionSource | null>(null);
const currentSource = computed(() => sessionSource(dashboard.value));
const remoteChanged = computed(() => {
  const initial = savedSource.value;
  const latest = currentSource.value;
  if (!initial || !latest) return initial !== latest;
  return initial.inventoryRevision !== latest.inventoryRevision || !sameSession(initial, latest);
});
const previewPending = ref(false);
const applyPending = ref(false);
const previewConfig = ref<string | null>(null);
const previewContext = ref<string | null>(null);
const lastPreviewSignature = ref<string | null>(null);
const lastPreviewFailureSignature = ref<string | null>(null);

const contextKey = computed(() => {
  const peer = currentSource.value?.peer;
  return peer ? `${peer.nodeId}:${peer.id}` : null;
});

const draftSignature = computed(() => draft.value ? JSON.stringify(draft.value) : null);
const dirty = computed(() => draftSignature.value !== savedSignature.value);

watch([dirty, draftSignature, applyPending], () => {
  selectionLock.value = dirty.value || applyPending.value ? Symbol("eBGP edit") : null;
}, { flush: "sync" });

function resetDraft(clearPreview = true): void {
  savedSource.value = currentSource.value;
  draft.value = dashboard.value && savedSource.value ? createSessionDraft(dashboard.value) : null;
  savedSignature.value = draftSignature.value;
  if (clearPreview) {
    previewConfig.value = null;
    previewContext.value = null;
  }
  lastPreviewSignature.value = null;
  lastPreviewFailureSignature.value = null;
}

function setPreviewConfig(config: string | null, context = contextKey.value): void {
  previewConfig.value = config;
  // An empty string is the valid preview of a disabled BGP session.
  previewContext.value = config !== null ? context : null;
}

function replaceDraft(next: SessionDraft | null, markDirty = true): void {
  draft.value = next;
  if (!markDirty) savedSignature.value = draftSignature.value;
}

function mutateDraft(mutator: (value: SessionDraft) => void): void {
  if (!draft.value) return;
  mutator(draft.value);
}

function rebaseDraft(): void {
  savedSource.value = currentSource.value;
  savedSignature.value = dashboard.value && savedSource.value ? JSON.stringify(createSessionDraft(dashboard.value)) : null;
  setPreviewConfig(null);
  lastPreviewSignature.value = null;
  lastPreviewFailureSignature.value = null;
}

function sessionPayload(): SessionMutationRequest | null {
  const peer = savedSource.value?.peer;
  if (!draft.value || !peer || remoteChanged.value) return null;
  return toSessionMutationRequest(draft.value, peer, savedSource.value?.session);
}

// A dashboard refresh with the same selection must never silently change
// the target underneath an open review, even for an untouched draft.
watch(contextKey, () => resetDraft(), { immediate: true, flush: "sync" });

export function confirmLeaveSession(): boolean {
  if (applyPending.value) return false;
  return !dirty.value || window.confirm("当前 eBGP 会话有未应用修改，是否放弃这些修改？");
}

export function useSessionStore() {
  return {
    draft,
    savedSource,
    currentSource,
    dirty,
    remoteChanged,
    previewPending,
    applyPending,
    previewConfig,
    previewContext,
    lastPreviewSignature,
    lastPreviewFailureSignature,
    draftSignature,
    contextKey,
    resetDraft,
    replaceDraft,
    mutateDraft,
    rebaseDraft,
    sessionPayload,
    setPreviewConfig,
  };
}
