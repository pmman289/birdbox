<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, ref, watch } from "vue";

import type { ChangeEvent } from "@birdbox/contracts/api";

import UiIcon from "../shared/UiIcon.vue";
import { copyText } from "../shared/copy-text";
import { dispatchToast } from "../shared/events";
import { useDashboardStore } from "./dashboard-store";
import BirdCode from "./BirdCode.vue";
import NodeSessions from "./NodeSessions.vue";
import { useSessionStore } from "../sessions/session-store";
import { extractBgpProtocolConfig } from "../sessions/session-config";

type RuntimeTab = "config" | "events";

const { dashboard } = useDashboardStore();
const { previewConfig, previewContext, contextKey, dirty, draft } = useSessionStore();
const activeTab = ref<RuntimeTab>("config");
const reader = ref<HTMLDialogElement>();
const expanded = ref(false);
const events = computed(() => [...(dashboard.value?.events ?? [])].reverse());
const preview = computed(() => previewContext.value === contextKey.value ? previewConfig.value : null);
const isDraft = computed(() => preview.value !== null && (dirty.value || !dashboard.value?.selectedPeer?.session));
const selectedSessionConfig = computed(() => {
  const session = dashboard.value?.selectedPeer?.session;
  if (preview.value !== null) return preview.value;
  if (!dashboard.value || !session || session.enabled === false) return null;
  return extractBgpProtocolConfig(dashboard.value.config, session.protocolName);
});
const configDisplay = computed(() => {
  if (selectedSessionConfig.value) return selectedSessionConfig.value;
  if (isDraft.value) return draft.value?.enabled === false
    ? "# 草稿已停用此会话，应用后不会生成协议块" : "# 当前草稿未生成协议块";
  const session = dashboard.value?.selectedPeer?.session;
  if (session?.enabled === false) return "# 会话已停用，未生成协议块";
  return session ? "# 当前 eBGP 配置暂不可用" : "# 当前 eBGP 会话尚未配置";
});

function readConfig() {
  if (!selectedSessionConfig.value) return;
  expanded.value = true;
  showDialog(reader.value);
}

watch([contextKey, selectedSessionConfig], ([key, source], [previousKey]) => {
  if (key !== previousKey || !source) closeDialog(reader.value);
});

async function copyConfig(): Promise<void> {
  if (!selectedSessionConfig.value) return;
  try {
    await copyText(selectedSessionConfig.value);
    dispatchToast("已复制当前显示的 eBGP 配置", "success");
  } catch {
    dispatchToast("无法访问剪贴板，请选中配置手动复制。", "error");
  }
}

function openRoutePath(): void {
  window.dispatchEvent(new CustomEvent("birdbox:route-path-open"));
}

function selectTab(tab: RuntimeTab): void {
  activeTab.value = tab;
}

function moveTabFocus(event: KeyboardEvent, tab: RuntimeTab): void {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === "Home" ? "config"
    : event.key === "End" ? "events"
    : tab === "events" ? "config" : "events";
  selectTab(next);
  document.querySelector<HTMLButtonElement>(next === "config" ? "#localConfigTab" : "#eventLogTab")?.focus();
}

const eventClock = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
function eventTime(event: ChangeEvent) {
  const instant = Date.parse(event.timestamp);
  return Number.isFinite(instant) ? eventClock.format(instant) : "时间未知";
}

</script>

<template>
  <NodeSessions @path="openRoutePath" />
  <div class="runtime-tabs">
    <div class="tabs" role="tablist" aria-label="配置与日志">
      <button id="localConfigTab" class="tab" :class="{ active: activeTab === 'config' }" type="button" role="tab" :aria-selected="activeTab === 'config'" aria-controls="localConfig" :tabindex="activeTab === 'config' ? 0 : -1" @click="selectTab('config')" @keydown="moveTabFocus($event, 'config')">当前 eBGP 配置<span v-if="isDraft">草稿预览</span></button>
      <button id="eventLogTab" class="tab" :class="{ active: activeTab === 'events' }" type="button" role="tab" :aria-selected="activeTab === 'events'" aria-controls="eventLog" :tabindex="activeTab === 'events' ? 0 : -1" @click="selectTab('events')" @keydown="moveTabFocus($event, 'events')">变更日志 <span>{{ dashboard?.events.length ?? 0 }}</span></button>
    </div>
    <div v-if="activeTab === 'config' && selectedSessionConfig" class="config-tools">
      <button type="button" class="copy-config" aria-label="复制当前显示的配置" title="复制当前显示的配置" @click="copyConfig">
        <UiIcon name="copy" :size="16" /><span>复制</span>
      </button>
      <button type="button" class="copy-config" aria-label="展开配置" title="展开配置" aria-haspopup="dialog" @click="readConfig">
        <UiIcon name="fit" :size="16" /><span>展开</span>
      </button>
    </div>
  </div>
  <div class="tab-panels">
    <pre id="localConfig" class="tab-panel" :class="{ active: activeTab === 'config' }" role="tabpanel" aria-labelledby="localConfigTab" tabindex="0"><BirdCode :source="configDisplay" /></pre>
    <div id="eventLog" class="tab-panel event-log" :class="{ active: activeTab === 'events' }" role="tabpanel" aria-labelledby="eventLogTab">
      <div v-if="events.length === 0" class="empty-cell"><UiIcon name="clock" :size="20" />尚无变更日志</div>
      <div v-for="(entry, index) in events" v-else :key="`${entry.timestamp}:${entry.nodeId}:${index}`" class="log-row" :class="entry.level">
        <time :datetime="entry.timestamp" :title="entry.timestamp">{{ eventTime(entry) }}</time><span>{{ entry.nodeId ?? "控制器" }}</span><strong>{{ entry.message }}</strong>
      </div>
    </div>
  </div>
  <dialog ref="reader" class="config-reader" aria-labelledby="readerTitle" @cancel.prevent="closeDialog(reader)" @close="expanded = false">
    <header>
      <div><h2 id="readerTitle">{{ isDraft ? "eBGP 草稿预览" : "当前 eBGP 配置" }}</h2>
        <small>{{ dashboard?.node?.name }} · {{ dashboard?.selectedPeer?.name }}</small>
      </div>
      <button type="button" class="secondary-button" @click="copyConfig"><UiIcon name="copy" :size="16" />复制配置</button>
      <button type="button" class="icon-button" aria-label="关闭配置预览" @click="closeDialog(reader)"><UiIcon name="close" /></button>
    </header>
    <div class="form-notice-slot"></div>
    <pre v-if="expanded && selectedSessionConfig" tabindex="0"><BirdCode :source="selectedSessionConfig" /></pre>
  </dialog>
</template>

<style scoped>
.config-tools { display: flex; align-items: center; flex-shrink: 0; }
.config-reader { width: min(1040px, 100vw - 28px); max-width: none; max-height: calc(100dvh - 28px); overflow: clip; }
.config-reader[open] { display: flex; flex-direction: column; }
.config-reader header { display: flex; align-items: center; gap: 10px; padding: 16px 20px; min-height: 0; overflow-y: auto; }
.config-reader header div { margin-right: auto; min-width: 0; overflow-wrap: anywhere; }
.config-reader h2 { margin: 0 0 4px; }
.config-reader small { color: var(--muted); font-size: 13px; }
.config-reader header button { flex-shrink: 0; }
.config-reader pre {
  margin: 0; min-height: 80px; padding: 24px; overflow: auto; overscroll-behavior: contain;
  background: var(--code); color: var(--code-text); white-space: pre-wrap; overflow-wrap: anywhere;
  font: 14px/1.8 var(--font-mono);
}
.config-reader pre:focus-visible { outline: 2px solid var(--network-wire); outline-offset: -3px; }
.event-log .empty-cell { display: flex; justify-content: center; align-items: center; gap: 8px; }
.log-row time { font: 12px/1.6 var(--font-mono); }
@media (max-width: 600px) {
  .config-reader header { padding: 12px; gap: 7px; }
  .config-reader header h2 { font-size: 16px; }
  .config-reader header .secondary-button { font-size: 12px; padding-inline: 8px; }
  .config-reader pre { padding: 14px; font-size: 13px; }
}
</style>
