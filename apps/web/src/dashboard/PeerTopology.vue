<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, nextTick, ref, watch } from "vue";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import UiIcon from "../shared/UiIcon.vue";
import NetworkDevice from "./NetworkDevice.vue";
import AddressText from "./AddressText.vue";
import { peerMatches, type PeerEntry } from "./peer-directory";

const props = defineProps<{
  node: ManagedNode;
  entries: readonly PeerEntry[];
  selectedId: string;
  loading: boolean;
  stale: boolean;
  error: string;
}>();
const emit = defineEmits<{ select: [id: string] }>();
const dialog = ref<HTMLDialogElement>();
const viewport = ref<HTMLElement>();
const opened = ref(false);
const search = ref("");
const attentionOnly = ref(false);
const page = ref(1);
const perPage = 6;
const highlight = ref("");
// Keep geometry stable on a status update; never mount an unbounded graph.
const matches = computed(() => peerMatches(
  opened.value ? props.entries : [], search.value, attentionOnly.value ? "attention" : "all", "all", "name",
));
const pages = computed(() => Math.max(1, Math.ceil(matches.value.length / perPage)));
const shown = computed(() => matches.value.slice((page.value - 1) * perPage, page.value * perPage));
const active = computed(() => highlight.value || props.selectedId);

function open() {
  opened.value = true;
  search.value = "";
  attentionOnly.value = false;
  page.value = Math.max(1, 1 + Math.floor(matches.value.findIndex(row => row.peer.id === props.selectedId) / perPage));
  void nextTick(() => {
    showDialog(dialog.value);
    if (viewport.value) viewport.value.scrollTop = 0;
    viewport.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  });
}

function move(event: KeyboardEvent, index: number) {
  const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (!step) return;
  event.preventDefault();
  const offset = ((page.value - 1) * perPage + index + step + matches.value.length) % matches.value.length;
  page.value = 1 + Math.floor(offset / perPage);
  void nextTick(() => viewport.value?.querySelectorAll<HTMLButtonElement>(".map-peer")[offset % perPage]?.focus());
}

function close() {
  closeDialog(dialog.value);
}

watch([search, attentionOnly], () => { page.value = 1; }, { flush: "sync" });
watch(pages, n => { page.value = Math.min(page.value, n); });
watch([search, attentionOnly, page], () => {
  highlight.value = "";
  if (viewport.value) viewport.value.scrollTop = 0;
});
watch(() => props.node.id, close);
defineExpose({ open, close });
</script>

<template>
  <dialog ref="dialog" class="peer-topology" aria-labelledby="peerMapTitle" @cancel.prevent="close" @close="opened = false; highlight = ''">
    <header>
      <h2 id="peerMapTitle"><UiIcon name="topology" :size="21" />Peer 拓扑</h2>
      <button type="button" class="icon-button" aria-label="关闭 Peer 拓扑" @click="close"><UiIcon name="close" /></button>
    </header>
    <div class="map-tools">
      <label class="map-search">
        <UiIcon name="search" :size="16" />
        <input v-model="search" type="search" maxlength="180" placeholder="名称 / IP / ASN / 协议" aria-label="搜索拓扑中的 Peer">
      </label>
      <button class="secondary-button" type="button" :aria-pressed="attentionOnly" @click="attentionOnly = !attentionOnly">
        <UiIcon name="warning" :size="15" />只看待关注
      </button>
    </div>
    <div v-if="error" role="alert" class="map-warning map-error">{{ error }} <span>可重新选择 Peer 重试。</span></div>
    <div v-else-if="stale" role="status" class="map-warning">节点状态待刷新，显示上次获取的连接状态。</div>
    <div ref="viewport" class="map-viewport" :class="{ stale }">
      <div v-if="shown.length" class="map-graph" :style="{ '--items': shown.length }">
        <div class="map-hub">
          <NetworkDevice kind="node" />
          <strong>{{ node.name }}</strong>
          <code>Router ID {{ node.routerId }}</code>
        </div>
        <svg class="map-wires" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <g v-for="({ peer, state }, i) in shown" :key="peer.id" :class="[state, { highlighted: peer.id === active }]">
            <path :d="`M0 50 C46 50 54 ${(i + .5) * 100 / shown.length} 100 ${(i + .5) * 100 / shown.length}`" />
          </g>
        </svg>
        <div v-for="({ peer, presentation, state }, i) in shown" :key="peer.id" class="map-entry" :class="state"
          :style="{ '--index': i }">
          <button class="map-peer" type="button" :class="{ highlighted: peer.id === active }"
            :aria-current="peer.id === selectedId ? 'true' : undefined" :disabled="loading"
            @pointerenter="highlight = peer.id" @pointerleave="highlight = ''" @focus="highlight = peer.id" @blur="highlight = ''"
            @keydown="move($event, i)" @click="emit('select', peer.id)">
            <span><strong>{{ peer.name }}</strong><code><AddressText :address="peer.address" /> · AS{{ peer.asn }}</code></span>
            <span class="peer-map-status">{{ presentation.label }}</span>
            <UiIcon name="next" :size="16" />
          </button>
        </div>
      </div>
      <div v-else class="map-empty">
        <UiIcon name="filter" :size="24" />没有匹配的 Peer
        <button type="button" class="secondary-button" @click="search = ''; attentionOnly = false">清除筛选</button>
      </div>
    </div>
    <footer>
      <span role="status">{{ matches.length }} 个 Peer<span v-if="pages > 1"> · 第 {{ page }} / {{ pages }} 页</span></span>
      <span v-if="pages === 1" class="map-hint">选择远端查看会话</span>
      <template v-else>
        <button type="button" class="compact-icon" aria-label="上一页拓扑" :disabled="page === 1" @click="page--"><UiIcon name="back" :size="16" /></button>
        <button type="button" class="compact-icon" aria-label="下一页拓扑" :disabled="page === pages" @click="page++"><UiIcon name="forward" :size="16" /></button>
      </template>
    </footer>
  </dialog>
</template>

<style scoped>
.peer-topology {
  width: min(906px, 100vw - 26px); max-width: none; max-height: calc(100dvh - 26px);
  color: var(--ink); overflow: clip;
}
.peer-topology[open] { display: flex; flex-direction: column; }
header, footer, h2, .map-tools, .map-search { display: flex; gap: 10px; align-items: center; }
header, footer, .map-tools { padding-inline: 22px; justify-content: space-between; }
header { padding-block: 16px; }
h2 { margin: 0; }
h2 svg, .map-search:focus-within svg { color: var(--accent); }
.map-tools { padding-bottom: 16px; }
.map-warning { flex: none; max-height: 22dvh; overflow: auto; overflow-wrap: anywhere; padding: 8px 16px; font-size: 13px; color: var(--amber-text); background: var(--amber-soft); }
.map-error { color: var(--red); background: var(--red-soft); }
.map-search { flex: 1; min-width: 0; position: relative; }
.map-search svg { position: absolute; left: 12px; color: var(--muted); }
.map-search input { padding-left: 36px; }
.map-tools button { font-size: 13px; }
.map-tools button[aria-pressed=true] { color: var(--amber-text); background: var(--amber-soft); border-color: currentColor; }
.map-viewport {
  overflow-y: auto; overscroll-behavior: contain; padding: 20px 26px;
  background: radial-gradient(circle, #c3d4ff23 .85px, transparent 1px) center / 17px 17px var(--network-bg);
  color: var(--network-ink); display: grid;
}
.map-graph {
  display: grid; grid-template-columns: 24% 24% 52%; grid-template-rows: repeat(var(--items), minmax(88px, 1fr));
  min-height: 280px; align-items: center;
}
.map-hub { grid-area: 1 / 1 / -1; text-align: center; display: grid; justify-items: center; gap: 5px; overflow-wrap: anywhere; }
.map-hub svg { width: 100px; margin-bottom: 4px; }
.map-wires { grid-area: 1 / 2 / -1; display: block; width: 100%; height: 100%; overflow: visible; }
.map-graph { --wire: var(--network-muted); }
.established { --wire: var(--network-positive); }
.error { --wire: #ffa3a8; }
.waiting { --wire: #ffcb77; }
.map-wires path {
  stroke: var(--wire); stroke-width: 1.5; fill: none; stroke-dasharray: 4 4; vector-effect: non-scaling-stroke;
  opacity: .66; transition: stroke var(--motion-base), opacity var(--motion-base);
}
.map-wires .established path { stroke-dasharray: none; }
.map-wires .highlighted path { stroke-width: 2; opacity: 1; }
.map-viewport:not(.stale) .map-wires .highlighted.established path { stroke-dasharray: 10 5; animation: trace-edge 1.3s linear infinite; }
@keyframes trace-edge { to { stroke-dashoffset: -30; } }
.map-entry { min-width: 0; grid-column: 3; padding-block: 6px; }
.map-peer:not(:focus) { transition: border-color var(--motion-fast), box-shadow var(--motion-base), background-color var(--motion-base); }
.map-hub svg { animation: show-router var(--motion-slow) var(--ease); }
.map-entry { animation: map-item 300ms calc(var(--index) * 32ms) var(--ease) backwards; }
@keyframes show-router { from { opacity: 0; transform: scale(.78); } }
@keyframes map-item { from { opacity: 0; transform: translateX(-8px); } }
.map-peer {
  display: flex; align-items: center; gap: 12px; width: 100%; min-height: 70px;
  background: #232d54; color: inherit; text-align: left; padding: 12px 16px; border-radius: 10px;
  border: 1px solid #424f7a; position: relative; overflow-wrap: anywhere;
}
.map-peer::before {
  content: ""; position: absolute; left: -5px; top: calc(50% - 4px);
  width: 8px; height: 8px; border-radius: 50%; background: var(--wire); box-shadow: 0 0 0 4px var(--network-bg);
}
.map-peer[aria-current] { background: #2f3b71; }
.map-peer.highlighted { border-color: var(--wire); box-shadow: 0 3px 16px #04062033; }
.map-peer:focus-visible { outline-color: var(--network-ink); }
.map-peer span:first-child { margin-right: auto; min-width: 0; }
.map-peer strong, .map-hub strong { font-size: 15px; }
code { display: block; margin-top: 4px; font: 12px/1.4 var(--font-mono); color: var(--network-muted); }
.peer-map-status { font-weight: 600; font-size: 12px; color: var(--wire); max-width: 38%; }
.map-peer svg { color: var(--network-muted); }
.map-empty { display: grid; justify-items: center; place-content: center; gap: 14px; min-height: 250px; }
footer { padding-block: 14px; font-size: 13px; color: var(--muted); }
footer > span:first-child { margin-right: auto; }
@media (max-width: 720px) {
  .map-viewport { padding: 12px 16px; }
  .map-graph { grid-template-columns: 25% 13% 62%; }
  .map-peer { flex-wrap: wrap; gap: 6px; padding: 10px 12px; }
  .map-peer span:first-child { width: 100%; }
  .peer-map-status { max-width: 88%; }
  .map-peer svg { margin-left: auto; }
}
@media (max-width: 520px) {
  header, footer, .map-tools { padding-inline: 14px; }
  .map-graph { display: block; }
  .map-wires { display: none; }
  .map-hub { grid-template-columns: 48px 1fr; justify-items: start; text-align: left; gap: 2px 8px; padding-bottom: 8px; }
  .map-hub svg { grid-row: 1 / 3; margin: 0; }
  .map-hub code { margin: 0; }
  .map-entry { position: relative; margin-left: 24px; padding-left: 24px; border-left: 1px solid #7482b3; }
  .map-entry::before { content: ""; position: absolute; top: 50%; left: 0; width: 24px; border-top: 1px dashed var(--wire); }
  .map-entry.established::before { border-top-style: solid; }
  .map-tools button { padding-inline: 8px; }
  .map-tools button svg { display: none; }
  .map-search input { font-size: 13px; }
}
@media (max-width: 359px) {
  .map-search svg { display: none; }
  .map-search input { padding-inline: 8px; }
  .map-tools { gap: 6px; }
}
@media (max-height: 520px) {
  header, footer { padding-block: 6px; }
  .map-tools { padding-bottom: 8px; }
  .map-viewport { padding-block: 8px; }
  .map-graph, .map-empty { min-height: 150px; }
  .map-graph { grid-template-rows: repeat(var(--items), minmax(72px, 1fr)); }
  .map-hub svg { width: 65px; margin: 0; }
  .map-peer { padding-block: 7px; min-height: 58px; }
}
@media (max-height: 315px) {
  .peer-topology[open] { overflow: auto; }
  .map-viewport { flex: none; }
}
</style>
