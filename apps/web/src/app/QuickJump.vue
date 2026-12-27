<script setup lang="ts">
import { closeDialog, showDialog, waitForDialogExit } from "../shared/dialog-motion";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { diagnosisTarget } from "../shared/route-evidence";
import UiIcon from "../shared/UiIcon.vue";
import { findDestinations, jumpItems, type Destination, type JumpItem } from "./navigation";

const emit = defineEmits<{ navigate: [destination: Destination] }>();
const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement>();
const input = ref<HTMLInputElement>();
const query = ref("");
const selected = ref(0);
const items = shallowRef<JumpItem[]>([]);
const matches = computed(() => findDestinations(items.value, query.value));
const address = computed(() => diagnosisTarget(query.value));
const visible = computed(() => matches.value.slice(0, 60));

async function open() {
  // Esc followed immediately by Ctrl+K still belongs to the same interaction.
  const closing = document.querySelectorAll<HTMLDialogElement>("dialog[data-closing]");
  if (closing.length) await Promise.all(Array.from(closing, waitForDialogExit));
  if (!dialog.value || document.querySelector("dialog[open]")) return;
  items.value = jumpItems(dashboard.value?.inventory);
  query.value = "";
  selected.value = 0;
  await nextTick();
  showDialog(dialog.value);
  input.value?.focus();
}

function navigate(item?: JumpItem) {
  if (!item) return;
  const target = item.target;
  go(target.kind === "resource" && target.resourceId && target.id === "statics" && address.value
    ? { ...target, keyword: query.value.trim() } : target);
}

function go(target: Destination) {
  closeDialog(dialog.value, () => emit("navigate", target));
}

function highlight(index: number) {
  const count = visible.value.length;
  selected.value = count ? (index + count) % count : 0;
  void nextTick(() => {
    dialog.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  });
}

function handleKey(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (event.key === "ArrowDown") highlight(selected.value + 1);
  else if (event.key === "ArrowUp") highlight(selected.value - 1);
  else if (event.key === "Enter") navigate(visible.value[selected.value]);
  else return;
  event.preventDefault();
}

function handleShortcut(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented || event.altKey || event.shiftKey
    || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k") return;
  const active = document.querySelector("dialog[open]:not([data-closing])");
  if (active && active !== dialog.value) return;
  event.preventDefault();
  if (event.repeat) return;
  if (active) closeDialog(dialog.value);
  else void open();
}

onMounted(() => window.addEventListener("keydown", handleShortcut, true));
onBeforeUnmount(() => window.removeEventListener("keydown", handleShortcut, true));
defineExpose({ open });
</script>

<template>
  <dialog ref="dialog" class="quick-jump" aria-label="快速跳转"
    @cancel.prevent="closeDialog(dialog)" @click.self="closeDialog(dialog)" @close="!dialog?.open && (items = [])">
    <div class="jump-search">
      <UiIcon name="search" :size="21" />
      <input ref="input" v-model="query" autocomplete="off" autofocus placeholder="搜索工作区、资源名称、前缀、节点或 Peer"
        role="combobox" aria-label="搜索跳转目标" aria-autocomplete="list" aria-controls="jumpResults"
        :aria-expanded="true" :aria-activedescendant="visible.length ? 'jump-' + selected : undefined"
        @input="highlight(0)" @keydown="handleKey">
      <button class="icon-button" type="button" aria-label="关闭快速跳转" @click="closeDialog(dialog)"><UiIcon name="close" /></button>
    </div>
    <div id="jumpResults" role="listbox" aria-label="跳转目标" class="jump-results">
      <div v-for="(item, index) in visible" :id="'jump-' + index" :key="index" role="option"
        :aria-selected="selected === index" @pointermove="selected = index"
        @mousedown.prevent @click="navigate(item)">
        <UiIcon :name="item.icon" />
        <span><strong>{{ item.title }}</strong><small>{{ item.hint }}</small></span>
        <UiIcon name="enter" :size="16" />
      </div>
    </div>
    <div v-if="!visible.length" class="jump-empty" role="status">没有匹配项，试试资源名称、前缀或 ASN。</div>
    <div v-if="query.trim() && (!visible.length || address)" class="jump-actions">
      <button class="secondary-button" type="button" @click="go({ kind: 'resource', id: 'statics', keyword: query.trim() })">
        在 Static 中搜索原词
      </button>
      <button v-if="dashboard?.node && address" class="secondary-button" type="button"
        @click="go({ kind: 'route', address: address.address })">查询目标 IP · {{ address.address }}</button>
    </div>
    <div class="jump-hints">
      <span v-if="matches.length > visible.length">仅显示前 {{ visible.length }} 项，请缩小搜索范围</span>
      <span v-else>快速跳转</span>
      <small>↑ ↓ 选择　Enter 打开　Esc 关闭</small>
    </div>
  </dialog>
</template>

<style scoped>
.jump-actions { display: flex; flex-wrap: wrap; gap: 8px; padding: 10px 14px; }
.jump-actions button { white-space: normal; overflow-wrap: anywhere; }
.quick-jump { width: min(570px, calc(100vw - 24px)); margin: min(14svh, 140px) auto auto; max-height: 82dvh; overflow: auto; }
.jump-search, .jump-hints, .jump-results [role="option"] { display: flex; align-items: center; gap: 12px; }
.jump-search { color: var(--muted); padding: 10px 14px 10px 20px; border-bottom: 1px solid var(--line); }
.jump-search input { flex: 1; font-size: 16px; border: 0; box-shadow: none; padding: 0; }
.jump-search:focus-within { color: var(--accent); }
.jump-search button { border: 0; }
.jump-results { max-height: min(48dvh, 414px); padding: 8px; overflow-y: auto; overscroll-behavior: contain; scroll-padding: 8px; }
.jump-results [role="option"] {
  padding: 10px 14px; cursor: pointer; color: var(--ink-soft); border-radius: 9px;
  transition: background-color var(--motion-fast), color var(--motion-fast);
}
.jump-results [role="option"][aria-selected="true"] { background: var(--accent-soft); color: var(--accent-dark); }
.jump-results [role="option"] > :last-child { transition: opacity var(--motion-fast), transform var(--motion-base) var(--ease); }
.jump-results [role="option"][aria-selected="false"] > :last-child { opacity: 0; transform: translateX(6px); }
.jump-results span { flex: 1; display: flex; align-items: center; gap: 12px; justify-content: space-between; overflow-wrap: anywhere; }
.jump-results small { color: var(--muted); font-size: 12px; }
.jump-hints { color: var(--muted); font-size: 12px; padding: 12px 20px; background: var(--surface-soft); justify-content: space-between; border-top: 1px solid var(--line); }
.jump-hints small { font-size: 12px; }
.jump-empty { padding: 24px 20px 36px; color: var(--muted); text-align: center; }
@media (max-width: 620px), (max-height: 580px) {
  .quick-jump { margin-top: 12px; }
  .jump-results { max-height: min(60dvh, calc(100dvh - 124px)); }
  .jump-results span { display: grid; gap: 2px; }
  .jump-search { gap: 8px; padding-inline: 12px 8px; }
  .jump-search input::placeholder { font-size: 13px; }
  .jump-hints small { display: none; }
}
</style>
