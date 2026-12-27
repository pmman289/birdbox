<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import type { NodeHealthSummary } from "@birdbox/contracts/api";
import ThemeToggle from "../shared/ThemeToggle.vue";
import UiIcon from "../shared/UiIcon.vue";
import { workspaces, type Workspace } from "./navigation";

defineProps<{
  theme: "light" | "dark";
  active: Workspace;
  loading: boolean;
  health: { status: string; text: string };
  nodes?: NodeHealthSummary[];
  warning: string;
}>();
const emit = defineEmits<{
  toggleTheme: [];
  select: [workspace: Workspace];
  jump: [];
  node: [id: string];
  refresh: [];
  settings: [];
  logout: [];
}>();
const tabs = ref<HTMLElement>();
const state = ref<HTMLElement>();
const expanded = ref(false);
const version = __BIRDBOX_VERSION__;
const statusButton = ref<HTMLButtonElement>();
const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";

function moveTab(event: KeyboardEvent, current: number) {
  const count = workspaces.length;
  const offsets: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  const offset = offsets[event.key];
  const index = event.key === "Home" ? 0 : event.key === "End" ? count - 1
    : offset ? (current + count + offset) % count : -1;
  const next = workspaces[index];
  if (!next) return;
  event.preventDefault();
  emit("select", next.id);
  void nextTick(focusSelectedTab);
}

// Leaving a draft may be cancelled, or OSPF may be waiting for confirmation.
function focusSelectedTab() {
  if (!document.querySelector("dialog[open]")) tabs.value?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
}

function restoreTabFocus() {
  if (tabs.value?.contains(document.activeElement)) focusSelectedTab();
}

function selectTab(workspace: Workspace) {
  emit("select", workspace);
  // A pointer click also moves focus, even if leaving a draft is cancelled.
  void nextTick(restoreTabFocus);
}

defineExpose({ focusSelectedTab, restoreTabFocus });

function closeStatus() {
  expanded.value = false;
  statusButton.value?.focus({ preventScroll: true });
}

function healthDetail(node: NodeHealthSummary) {
  if (node.status === "error") return node.error || (!node.reachable ? "节点不可达" : "BIRD 未运行");
  if (node.status === "warning") return `在线 · ${node.activeSessions - node.normalSessions} 个会话异常`;
  return node.version ? "在线 · " + node.version : "在线";
}

function dismiss(event: Event) {
  if (!state.value?.contains(event.target as Node)) expanded.value = false;
}

onMounted(() => {
  document.addEventListener("pointerdown", dismiss);
  document.addEventListener("focusin", dismiss);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", dismiss);
  document.removeEventListener("focusin", dismiss);
});
</script>

<template>
  <header id="appHeader" class="app-header">
    <div class="header-inner">
      <div class="brand-block" :title="'Birdbox v' + version">
        <img :src="'/birdbox.svg'" alt="" width="37" height="37">
        <h1>Birdbox</h1>
      </div>
      <nav ref="tabs" class="workspace-tabs" role="tablist" aria-label="Birdbox 工作区" aria-orientation="horizontal"
        :style="{ '--position': workspaces.findIndex(item => item.id === active), '--count': workspaces.length }">
        <button v-for="(item, index) in workspaces" :id="item.id + 'Tab'" :key="item.id" type="button"
          class="workspace-tab" :class="{ active: active === item.id }" role="tab"
          :aria-selected="active === item.id" :aria-controls="item.id" :data-workspace="item.id"
          :tabindex="active === item.id ? 0 : -1" @click="selectTab(item.id)" @keydown="moveTab($event, index)">
          <UiIcon :name="item.icon" :size="18" /><span>{{ item.label }}</span>
        </button>
      </nav>
      <div class="header-actions">
        <button type="button" class="quick-trigger icon-button" title="快速跳转" :aria-label="'快速跳转 ' + shortcut"
          aria-keyshortcuts="Control+k Meta+k" aria-haspopup="dialog" @click="emit('jump')">
          <UiIcon name="search" :size="18" /><span>快速跳转</span><kbd>{{ shortcut }}</kbd>
        </button>
        <div ref="state" class="global-state-wrap" @keydown.esc="closeStatus">
          <button id="globalState" ref="statusButton" type="button" class="global-state" :class="health.status"
            :aria-expanded="expanded" :title="health.text" aria-controls="globalStateTooltip"
            :aria-label="health.text + '，查看节点状态详情'" @click="expanded = !expanded">
            <i aria-hidden="true"></i><span>{{ health.text }}</span><UiIcon name="down" :size="14" />
            <UiIcon v-if="health.status === 'warning' || health.status === 'error'" class="health-alert-icon" name="warning" :size="18" />
          </button>
          <div v-show="expanded" id="globalStateTooltip" class="global-state-tooltip" role="region"
            aria-label="节点状态详情">
            <div class="state-title">
              <strong>节点状态详情</strong>
              <span>v{{ version }}</span>
            </div>
            <p>{{ health.text }}</p>
            <p v-if="warning" class="state-warning">{{ warning }}</p>
            <p v-if="nodes?.length" class="state-scope">统计包含 eBGP 和 iBGP。选择节点可查看 eBGP 会话。</p>
            <div v-if="nodes?.length" class="state-nodes">
              <button v-for="entry in nodes" :key="entry.nodeId" type="button" :class="entry.status"
                :disabled="loading" @click="closeStatus(); emit('node', entry.nodeId)">
                <i aria-hidden="true"></i>
                <span>{{ entry.name }}<small>{{ healthDetail(entry) }}</small></span>
                <span v-if="entry.activeSessions" class="state-ratio">{{ entry.normalSessions }}/{{ entry.activeSessions }} 会话</span>
                <UiIcon name="next" :size="15" />
              </button>
            </div>
          </div>
        </div>
        <button id="refreshButton" class="icon-button" :class="{ loading }" type="button"
          title="刷新状态" aria-label="刷新状态" :aria-busy="loading" :disabled="loading" @click="emit('refresh')">
          <UiIcon name="refresh" />
        </button>
        <ThemeToggle id="themeToggle" :theme="theme" @toggle="emit('toggleTheme')" />
        <button id="accountButton" class="icon-button" type="button" title="账户设置" aria-label="账户设置"
          aria-haspopup="dialog" @click="emit('settings')"><UiIcon name="settings" :size="19" /></button>
        <button id="logoutButton" class="icon-button" type="button" title="退出登录" aria-label="退出登录"
          @click="emit('logout')"><UiIcon name="logout" /></button>
      </div>
    </div>
  </header>
</template>

<style src="./header.css"></style>
