<script setup lang="ts">
import { computed, ref } from "vue";

import type { ChangeEvent } from "@birdbox/contracts/api";

import UiIcon from "../shared/UiIcon.vue";
import { copyText } from "../shared/copy-text";
import { dispatchToast } from "../shared/events";
import { useDashboardStore } from "./dashboard-store";
import { enabledFamilies, familyLabel, protocolPresentation, routeCount, routesAvailable } from "./presentation";
import { useSessionStore } from "../sessions/session-store";
import { extractBgpProtocolConfig } from "../sessions/session-config";

type RuntimeTab = "config" | "events";

const { dashboard } = useDashboardStore();
const { previewConfig, previewContext, contextKey, dirty } = useSessionStore();
const activeTab = ref<RuntimeTab>("config");
const peers = computed(() => dashboard.value?.peers ?? []);
const events = computed(() => [...(dashboard.value?.events ?? [])].reverse());
const preview = computed(() => previewContext.value === contextKey.value ? previewConfig.value : null);
const selectedSessionConfig = computed(() => {
  const session = dashboard.value?.selectedPeer?.session;
  if (!dashboard.value) return null;
  return preview.value || (session ? extractBgpProtocolConfig(dashboard.value.config, session.protocolName) : null);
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

function openRoutes(peerId: string): void {
  window.dispatchEvent(new CustomEvent("birdbox:routes-open", { detail: { peerId } }));
}

function openProtocolDetails(peerId: string): void {
  window.dispatchEvent(new CustomEvent("birdbox:protocol-details-open", { detail: { peerId } }));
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

function eventTime(event: ChangeEvent): string {
  return new Date(event.timestamp).toLocaleTimeString("zh-CN", { hour12: false });
}

</script>

<template>
  <div class="section-heading compact">
    <h2 id="inspectTitle"><UiIcon name="activity" :size="20" />节点会话</h2>
    <button class="secondary-button compact-command" type="button" :disabled="!dashboard?.node"
      title="从当前节点的 BIRD 路由表查询目标 IP 的下一跳路径" @click="openRoutePath"><UiIcon name="routes" :size="16" />查询路径</button>
  </div>
  <div class="protocol-table-wrap">
    <table>
      <thead><tr><th>Peer</th><th>地址</th><th>协议</th><th>状态</th><th>路由明细</th></tr></thead>
      <tbody>
        <tr v-if="peers.length === 0"><td colspan="5" class="empty-cell">尚无远端 Peer</td></tr>
        <tr v-for="peer in peers" v-else :key="peer.id" class="protocol-row">
          <td><strong>{{ peer.name }}</strong></td>
          <td data-label="地址"><code>{{ peer.address }}</code></td>
          <td data-label="协议"><code>{{ peer.session?.protocolName ?? "—" }}</code></td>
          <td>
            <button
              v-if="peer.session"
              class="table-state-button"
              type="button"
              :aria-label="`查看 ${peer.name} 的协议状态详情`"
              @click="openProtocolDetails(peer.id)"
            >
              <span class="table-state" :class="protocolPresentation(dashboard, peer).className">{{ protocolPresentation(dashboard, peer).label }}</span>
            </button>
            <span v-else class="table-state">未配置</span>
          </td>
          <td>
            <button
              v-if="peer.session"
              class="route-summary-button"
              type="button"
              :disabled="!routesAvailable(peer, dashboard)"
              :aria-label="`查看 ${peer.name} 的路由明细`"
              @click="openRoutes(peer.id)"
            >
              <span class="route-summary-copy">
                <strong>查看路由</strong>
                <template v-if="enabledFamilies(peer).length">
                  <span v-for="family in enabledFamilies(peer)" :key="family">
                    {{ familyLabel(family) }} ↓{{ routeCount(peer, family, "imported") ?? "—" }} ↑{{ routeCount(peer, family, "exported") ?? "—" }}
                  </span>
                </template>
                <span v-else>Channel 未启用</span>
              </span>
              <UiIcon name="forward" :size="14" />
            </button>
            <span v-else>-</span>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
  <div class="runtime-tabs">
    <div class="tabs" role="tablist" aria-label="配置与日志">
      <button id="localConfigTab" class="tab" :class="{ active: activeTab === 'config' }" type="button" role="tab" :aria-selected="activeTab === 'config'" aria-controls="localConfig" :tabindex="activeTab === 'config' ? 0 : -1" @click="selectTab('config')" @keydown="moveTabFocus($event, 'config')">当前 eBGP 配置<span v-if="preview && (dirty || !dashboard?.selectedPeer?.session)">草稿预览</span></button>
      <button id="eventLogTab" class="tab" :class="{ active: activeTab === 'events' }" type="button" role="tab" :aria-selected="activeTab === 'events'" aria-controls="eventLog" :tabindex="activeTab === 'events' ? 0 : -1" @click="selectTab('events')" @keydown="moveTabFocus($event, 'events')">变更日志 <span>{{ dashboard?.events.length ?? 0 }}</span></button>
    </div>
    <button v-if="activeTab === 'config' && selectedSessionConfig" type="button" class="copy-config"
      title="复制当前显示的配置" aria-label="复制当前显示的配置" @click="copyConfig">
      <UiIcon name="copy" :size="15" /><span>复制</span>
    </button>
  </div>
  <div class="tab-panels">
    <pre id="localConfig" class="tab-panel" :class="{ active: activeTab === 'config' }" role="tabpanel" aria-labelledby="localConfigTab" tabindex="0">{{ selectedSessionConfig ?? (dashboard?.selectedPeer?.session ? "# 当前 eBGP 配置暂不可用" : "# 当前 eBGP 会话尚未配置") }}</pre>
    <div id="eventLog" class="tab-panel event-log" :class="{ active: activeTab === 'events' }" role="tabpanel" aria-labelledby="eventLogTab">
      <div v-if="events.length === 0" class="empty-cell">尚无变更日志</div>
      <div v-for="entry in events" v-else :key="`${entry.timestamp}:${entry.nodeId}:${entry.message}`" class="log-row" :class="entry.level">
        <time>{{ eventTime(entry) }}</time><span>{{ entry.nodeId ?? "控制器" }}</span><strong>{{ entry.message }}</strong>
      </div>
    </div>
  </div>
</template>
