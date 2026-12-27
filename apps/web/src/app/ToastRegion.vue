<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { ToastType } from "../shared/events";
import UiIcon from "../shared/UiIcon.vue";

type Notice = { id: number; message: string; type: ToastType };
const notices = ref<Notice[]>([]);
const host = shallowRef<HTMLElement | null>(null);
const timers = new Map<number, number>();
let sequence = 0;
const offset = ref(16);

// Position global notices below the actual header, including the second
// navigation row on phones. Stop observing as soon as the queue drains.
watch(() => !host.value && notices.value.length > 0, (visible, _, cleanup) => {
  if (!visible) return;
  const header = document.getElementById("appHeader");
  if (!header) return;
  function measure() { offset.value = Math.max(12, Math.ceil(header!.getBoundingClientRect().bottom) + 8); }
  measure();
  const resize = new ResizeObserver(measure);
  resize.observe(header);
  window.addEventListener("scroll", measure, { passive: true });
  cleanup(() => {
    resize.disconnect();
    window.removeEventListener("scroll", measure);
  });
});

// A modal dialog makes the rest of the document inert. Keep notices and
// their dismiss buttons in the accessible part of the active editor.
function setNoticeHost(target: HTMLElement | null) {
  if (target === host.value) return;
  clear();
  host.value = target;
  target?.closest("dialog")?.addEventListener("close", clear);
}

function pause(id: number) {
  window.clearTimeout(timers.get(id));
  timers.delete(id);
}

function dismiss(id: number) {
  pause(id);
  notices.value = notices.value.filter(notice => notice.id !== id);
}

function resume(item: Notice) {
  pause(item.id);
  timers.set(item.id, window.setTimeout(() => dismiss(item.id), item.type === "error" ? 8000 : 4300));
}

function show(message: string, type: ToastType) {
  const dialog = document.activeElement?.closest("dialog[open]:not([data-closing])") ?? document.querySelector("dialog.form-dialog[open]:not([data-closing])");
  setNoticeHost(dialog?.querySelector<HTMLElement>(".form-notice-slot") ?? null);
  const duplicate = notices.value.find(item => item.type === type && item.message === message);
  if (duplicate) return resume(duplicate);
  const limit = host.value ? 1 : window.matchMedia("(max-width: 640px)").matches ? 2 : 4;
  while (notices.value.length >= limit) dismiss((notices.value.find(n => n.type !== "error") ?? notices.value[0]!).id);
  const item = { id: ++sequence, message, type };
  notices.value.push(item);
  resume(item);
}

function clear() {
  host.value?.closest("dialog")?.removeEventListener("close", clear);
  host.value = null;
  for (const id of timers.keys()) pause(id);
  notices.value = [];
}

onBeforeUnmount(clear);
defineExpose({ show, clear });
</script>

<template>
  <Teleport :to="host ?? 'body'" :disabled="!host">
    <div id="toastRegion" class="toast-region" :class="{ embedded: host }" :style="{ '--notice-offset': offset + 'px' }">
      <TransitionGroup name="notice" :css="!host">
        <div v-for="item in notices" :key="item.id" class="toast" :class="item.type"
          :role="item.type === 'error' ? 'alert' : 'status'" aria-atomic="true"
          @mouseenter="pause(item.id)" @mouseleave="resume(item)" @focusin="pause(item.id)" @focusout="resume(item)">
          <UiIcon :name="item.type === 'error' ? 'warning' : item.type === 'success' ? 'check' : 'info'" />
          <span>{{ item.message }}</span>
          <button type="button" class="icon-button" :aria-label="host ? '收起提示' : '关闭通知'" @click="dismiss(item.id)"><UiIcon name="close" :size="16" /></button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.toast-region {
  position: fixed; z-index: 29; top: max(var(--notice-offset), env(safe-area-inset-top)); right: var(--page-gutter);
  display: grid; gap: 8px; width: min(380px, calc(100vw - 2 * var(--page-gutter))); pointer-events: none;
}
.toast {
  display: grid; align-items: center; gap: 12px; grid-template-columns: auto minmax(0, 1fr) auto;
  color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 12px;
  box-shadow: var(--shadow); padding: 10px 8px 10px 14px; pointer-events: auto;
}
.toast > .ui-icon { color: var(--accent); }
.toast.error > .ui-icon { color: var(--red); }
.toast.success > .ui-icon { color: var(--positive); }
.toast span { max-height: 16dvh; overflow: auto; overflow-wrap: anywhere; font-size: 13px; }
.toast button { width: 32px; height: 32px; color: var(--muted); border: 0; }
@media (max-width: 640px), (max-height: 540px) {
  .toast-region:not(.embedded) .toast { gap: 7px; padding: 5px 6px 5px 11px; }
  .toast-region:not(.embedded) .toast span { max-height: min(12dvh, 76px); }
  .toast-region:not(.embedded) .toast button { width: 38px; height: 38px; }
}
.toast-region.embedded {
  position: static;
  gap: 0;
  width: 100%;
  max-height: min(140px, 17dvh);
  overflow: auto;
  pointer-events: auto;
}
.embedded .toast {
  gap: 9px;
  padding: 5px var(--form-gutter);
  background: var(--accent-soft);
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
.embedded .toast.error { color: var(--red); background: var(--red-soft); }
.embedded .toast.success { color: var(--positive); background: var(--positive-soft); }
.embedded .toast span { max-height: none; font-size: 12px; line-height: 1.55; }
.notice-enter-active, .notice-leave-active, .notice-move { transition: transform var(--motion-base) var(--ease), opacity var(--motion-base); }
.notice-enter-from, .notice-leave-to { transform: translateY(-10px); opacity: 0; }
.notice-leave-active { pointer-events: none; }
</style>
