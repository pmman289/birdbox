<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import ThemeToggle from "../shared/ThemeToggle.vue";
import UiIcon from "../shared/UiIcon.vue";
import { workspaces, type Workspace } from "./navigation";

const props = defineProps<{
  theme: "light" | "dark";
  active: Workspace;
  loading: boolean;
  health: { status: string; text: string };
  details: string[];
}>();
const emit = defineEmits<{
  toggleTheme: [];
  select: [workspace: Workspace];
  jump: [];
  refresh: [];
  settings: [];
  logout: [];
}>();
const tabs = ref<HTMLElement>();
const state = ref<HTMLElement>();
const expanded = ref(false);
const selectedIndex = computed(() => workspaces.findIndex(tab => tab.id === props.active));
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
  void nextTick(() => {
    // Leaving a draft may be cancelled, or OSPF may be waiting for confirmation.
    if (!document.querySelector("dialog[open]")) tabs.value?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  });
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
      <div class="brand-block">
        <img :src="'/birdbox.svg'" alt="" width="36" height="36">
        <h1>Birdbox</h1>
      </div>
      <nav ref="tabs" class="workspace-tabs" role="tablist" aria-label="Birdbox 工作区" :data-active="selectedIndex">
        <button v-for="(item, index) in workspaces" :id="item.id + 'Tab'" :key="item.id" type="button"
          class="workspace-tab" :class="{ active: active === item.id }" role="tab"
          :aria-selected="active === item.id" :aria-controls="item.id" :data-workspace="item.id"
          :tabindex="active === item.id ? 0 : -1" @click="emit('select', item.id)" @keydown="moveTab($event, index)">
          <UiIcon :name="item.icon" :size="17" />{{ item.label }}
        </button>
      </nav>
      <div class="header-actions">
        <button type="button" class="quick-trigger icon-button" title="快速跳转" aria-label="快速跳转"
          aria-keyshortcuts="Control+k Meta+k" aria-haspopup="dialog" @click="emit('jump')">
          <UiIcon name="search" /><span>快速跳转</span><kbd>{{ shortcut }}</kbd>
        </button>
        <div ref="state" class="global-state-wrap" @keydown.esc="expanded = false">
          <button id="globalState" type="button" class="global-state" :class="health.status"
            :aria-expanded="expanded" :title="health.text" aria-controls="globalStateTooltip"
            :aria-label="health.text + '，查看节点状态详情'" @click="expanded = !expanded">
            <i aria-hidden="true"></i><span>{{ health.text }}</span><UiIcon name="down" :size="13" />
          </button>
          <div v-show="expanded" id="globalStateTooltip" class="global-state-tooltip" role="region"
            aria-label="节点状态详情" tabindex="0">
            <strong>节点状态详情</strong>
            <p>{{ health.text }}</p>
            <div v-for="(detail, index) in details" :key="index">{{ detail }}</div>
          </div>
        </div>
        <button id="refreshButton" class="icon-button" :class="{ loading }" type="button"
          title="刷新状态" aria-label="刷新状态" :aria-busy="loading" :disabled="loading" @click="emit('refresh')">
          <UiIcon name="refresh" />
        </button>
        <ThemeToggle id="themeToggle" :theme="theme" @toggle="emit('toggleTheme')" />
        <span class="header-divider" aria-hidden="true"></span>
        <button id="accountButton" class="icon-button" type="button" title="账户设置" aria-label="账户设置"
          aria-haspopup="dialog" @click="emit('settings')"><UiIcon name="settings" :size="20" /></button>
        <button id="logoutButton" class="icon-button" type="button" title="退出登录" aria-label="退出登录"
          @click="emit('logout')"><UiIcon name="logout" /></button>
      </div>
    </div>
  </header>
</template>

<style src="./header.css"></style>
