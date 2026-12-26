<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { DashboardPeer } from "@birdbox/contracts/api";
import type { ResourceWorkspaceTarget } from "../shared/events";
import { scrollBehavior } from "../shared/motion";
import UiIcon from "../shared/UiIcon.vue";
import { useDashboardStore } from "./dashboard-store";
import { isEbgpDashboardPeer } from "./peer-kind";
import { enabledFamilies, familyLabel, protocolPresentation, routeCount, routesAvailable } from "./presentation";
import PeerSessionDetail from "./PeerSessionDetail.vue";

const props = defineProps<{ select: (nodeId: string | null, peerId: string | null) => Promise<boolean> }>();
const { dashboard, loading, updatedAt } = useDashboardStore();
type PeerStatus = "established" | "waiting" | "unconfigured" | "disabled" | "error";
type StatusFilter = "all" | "attention" | PeerStatus;
type ConfigFilter = "all" | "configured" | "unconfigured";
const searchTerm = ref("");
const statusFilter = ref<StatusFilter>("all");
const configFilter = ref<ConfigFilter>("all");
const mobileDetailVisible = ref(false);
const detail = ref<HTMLElement>();
const peerList = ref<HTMLElement>();
const nodes = computed(() => dashboard.value?.inventory.nodes ?? []);
const peers = computed(() => (dashboard.value?.peers ?? []).filter(isEbgpDashboardPeer));
const node = computed(() => dashboard.value?.node ?? null);
const selectedPeerId = computed(() => dashboard.value?.selection.peerId ?? "");
const currentPeer = computed(() => peers.value.find(peer => peer.id === selectedPeerId.value));
const updatedAtLabel = computed(() => updatedAt.value === null
  ? "尚未刷新"
  : "更新于 " + new Date(updatedAt.value).toLocaleTimeString("zh-CN", { hour12: false }));

function statusGroup(peer: DashboardPeer): PeerStatus {
  const status = protocolPresentation(dashboard.value, peer);
  if (status.className === "unknown") return "waiting";
  return status.className === "down" ? "error" : status.className;
}

function needsAttention(state: PeerStatus): boolean {
  return state === "error" || state === "waiting";
}

const sumByStatus = computed(() => {
  const totals = { established: 0, attention: 0 };
  for (const peer of peers.value) {
    const state = statusGroup(peer);
    if (state === "established") totals.established++;
    if (needsAttention(state)) totals.attention++;
  }
  return totals;
});
const priority = { error: 0, established: 1, waiting: 2, disabled: 3, unconfigured: 3 };
const filtersActive = computed(() => Boolean(searchTerm.value.trim()) || statusFilter.value !== "all" || configFilter.value !== "all");
const filteredPeers = computed(() => {
  const term = searchTerm.value.trim().toLocaleLowerCase();
  return peers.value
    .filter(peer => {
      const searchable = [peer.name, peer.address, "AS" + peer.asn, peer.session?.protocolName ?? ""].join(" ").toLocaleLowerCase();
      if (term && !searchable.includes(term)) return false;
      if (statusFilter.value !== "all") {
        const state = statusGroup(peer);
        if (statusFilter.value === "attention" ? !needsAttention(state) : state !== statusFilter.value) return false;
      }
      if (configFilter.value === "configured" && !peer.session) return false;
      if (configFilter.value === "unconfigured" && peer.session) return false;
      return true;
    })
    .sort((a, b) => priority[statusGroup(a)] - priority[statusGroup(b)] || a.name.localeCompare(b.name, "zh-CN"));
});
const selectedPeer = computed(() => filteredPeers.value.find(peer => peer.id === selectedPeerId.value));

function clearFilters() {
  searchTerm.value = "";
  statusFilter.value = "all";
  configFilter.value = "all";
}

watch(() => node.value?.id, () => {
  clearFilters();
  mobileDetailVisible.value = false;
});

function focusEditor() {
  const editor = document.querySelector<HTMLElement>("#sessionEditorApp .session-section");
  if (!editor) return;
  editor.scrollTop = 0;
  editor.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  editor.querySelector<HTMLElement>("#protocolName, input:not([disabled]), select:not([disabled])")?.focus({ preventScroll: true });
}

function narrow() {
  return window.matchMedia("(max-width: 799px)").matches;
}

async function choose(nodeId: string, peerId: string | null, action: "list" | "detail" | "edit", reset = false) {
  const unchanged = nodeId === node.value?.id && peerId === selectedPeerId.value;
  if (!unchanged && !await props.select(nodeId, peerId)) return;
  await nextTick();
  if (node.value?.id !== nodeId || (peerId && peerId !== selectedPeerId.value)) return;
  if (reset) clearFilters();
  mobileDetailVisible.value = action !== "list" && narrow();
  await nextTick();
  if (action === "edit") focusEditor();
  else if (mobileDetailVisible.value) {
    detail.value?.focus({ preventScroll: true });
    detail.value?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  } else if (reset) {
    peerList.value?.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }
}

function selectNode(event: Event) {
  const input = event.currentTarget as HTMLSelectElement;
  const id = input.value;
  // Preserve the actual selection until draft confirmation and the request both succeed.
  input.value = node.value?.id ?? "";
  void choose(id, null, "list", true);
}

function selectPeer(event: Event) {
  const input = event.currentTarget as HTMLSelectElement;
  const id = input.value;
  input.value = selectedPeerId.value;
  if (node.value) void choose(node.value.id, id, "detail", true);
}

function jumpTo(nodeId: string, peerId: string | null) {
  return choose(nodeId, peerId, peerId ? "detail" : "list", true);
}

async function backToList() {
  mobileDetailVisible.value = false;
  await nextTick();
  const selected = peerList.value?.querySelector<HTMLElement>(".selected .peer-pick");
  selected?.focus({ preventScroll: true });
  selected?.scrollIntoView({ block: "nearest", behavior: scrollBehavior() });
}

function focusPeer(index: number) {
  const rows = peerList.value?.querySelectorAll<HTMLButtonElement>(".peer-pick");
  if (rows?.length) rows[(index + rows.length) % rows.length]?.focus();
}

function openResource(target: ResourceWorkspaceTarget) {
  window.dispatchEvent(new CustomEvent("birdbox:workspace-resource-open", { detail: { target } }));
}
function openRoutes(peerId: string) {
  window.dispatchEvent(new CustomEvent("birdbox:routes-open", { detail: { peerId } }));
}
function openDetails(peerId: string) {
  window.dispatchEvent(new CustomEvent("birdbox:protocol-details-open", { detail: { peerId } }));
}

defineExpose({ jumpTo });
</script>

<template>
  <section class="ebgp-overview-section" aria-labelledby="ebgpOverviewTitle" :aria-busy="loading">
    <div class="overview-heading">
      <div>
        <h2 id="ebgpOverviewTitle">Peer 会话总览</h2>
        <span class="updated-at"><UiIcon name="clock" :size="14" />{{ loading ? "正在更新…" : updatedAtLabel }}</span>
      </div>
      <div v-if="dashboard && nodes.length" class="selection-section" role="group" aria-label="节点与远端选择">
        <div class="selection-group">
          <div class="selection-label">
            <label for="nodeSelect">受管节点</label>
            <button type="button" aria-label="前往资源管理 Tab 管理受管节点" @click="openResource('nodes')">管理<UiIcon name="go" :size="13" /></button>
          </div>
          <div class="select-actions">
            <UiIcon name="server" :size="17" />
            <select id="nodeSelect" :value="node?.id ?? ''" :disabled="loading" @change="selectNode">
              <option v-for="item in nodes" :key="item.id" :value="item.id">{{ item.name }}</option>
            </select>
            <UiIcon name="down" :size="15" />
          </div>
        </div>
        <UiIcon class="selection-arrow" name="transfer" :size="18" />
        <div class="selection-group">
          <div class="selection-label">
            <label for="peerSelect">eBGP 远端</label>
            <button type="button" aria-label="前往资源管理 Tab 管理 eBGP 远端" @click="openResource('peers')">管理<UiIcon name="go" :size="13" /></button>
          </div>
          <div class="select-actions">
            <UiIcon name="globe" :size="17" />
            <select id="peerSelect" :value="selectedPeerId" :disabled="loading || !peers.length" @change="selectPeer">
              <option v-if="!peers.length" value="">尚无远端 Peer</option>
              <option v-for="item in peers" :key="item.id" :value="item.id">{{ item.name }} · AS{{ item.asn }}</option>
            </select>
            <UiIcon name="down" :size="15" />
          </div>
        </div>
      </div>
    </div>

    <div v-if="!dashboard && loading" class="overview-skeleton" role="status">
      <span class="visually-hidden">正在加载会话状态…</span>
    </div>
    <div v-else-if="dashboard && (!node || !peers.length)" class="overview-empty">
      <div class="empty-link" aria-hidden="true"><UiIcon name="server" :size="30" /><i></i><UiIcon name="globe" :size="30" /></div>
      <h3>{{ node ? "尚无远端 Peer" : "尚无受管节点" }}</h3>
      <p>{{ node ? "为 " + node.name + " 添加远端 Peer，即可配置 eBGP 会话。" : "先接入一台运行 BIRD 2 的节点，再添加远端 Peer 并配置会话。" }}</p>
      <button class="primary-button" type="button" @click="openResource(node ? 'peers' : 'nodes')">
        {{ node ? "管理 eBGP 远端" : "前往资源管理" }}<UiIcon name="forward" :size="16" />
      </button>
    </div>

    <div v-else-if="node" class="ebgp-workbench" :class="{ 'mobile-detail-open': mobileDetailVisible }">
      <section class="ebgp-peer-list-panel" aria-label="eBGP Peer 列表">
        <div class="peer-totals" role="group" aria-label="按会话状态筛选">
          <button type="button" :aria-pressed="statusFilter === 'all'" @click="statusFilter = 'all'">全部 Peer <b>{{ peers.length }}</b></button>
          <button type="button" :aria-pressed="statusFilter === 'established'" @click="statusFilter = statusFilter === 'established' ? 'all' : 'established'">
            <i class="established"></i>已建立 <b>{{ sumByStatus.established }}</b>
          </button>
          <button type="button" title="异常、未加载或等待运行" :aria-pressed="statusFilter === 'attention'" @click="statusFilter = statusFilter === 'attention' ? 'all' : 'attention'">
            <i class="attention"></i>待关注 <b>{{ sumByStatus.attention }}</b>
          </button>
        </div>
        <div class="ebgp-list-toolbar">
          <label class="ebgp-search-field" for="ebgpPeerSearch">
            <span class="visually-hidden">搜索 Peer</span><UiIcon name="search" :size="17" />
            <input id="ebgpPeerSearch" v-model="searchTerm" type="search" placeholder="搜索名称、地址、ASN 或协议名">
          </label>
          <div class="ebgp-filter-row">
            <label for="ebgpStatusFilter" class="visually-hidden">状态</label>
            <select id="ebgpStatusFilter" v-model="statusFilter">
              <option value="all">全部状态</option><option value="established">Established</option>
              <option value="attention">待关注</option><option value="error">异常</option>
              <option value="waiting">未加载或等待运行</option><option value="unconfigured">未配置</option><option value="disabled">已停用</option>
            </select>
            <label for="ebgpConfigFilter" class="visually-hidden">配置</label>
            <select id="ebgpConfigFilter" v-model="configFilter"><option value="all">全部配置</option><option value="configured">已配置</option><option value="unconfigured">未配置</option></select>
          </div>
          <div v-if="filtersActive" class="ebgp-filter-summary">
            <span role="status">匹配 {{ filteredPeers.length }} / {{ peers.length }} 个 Peer</span>
            <button v-if="filteredPeers.length" type="button" @click="clearFilters">清除筛选</button>
          </div>
        </div>
        <div v-if="!filteredPeers.length" class="ebgp-list-empty">
          <UiIcon name="search" :size="26" />
          <span>没有匹配的 Peer</span>
          <button class="secondary-button compact-command" type="button" @click="clearFilters">清除筛选</button>
        </div>
        <ul v-else ref="peerList" class="ebgp-peer-list" aria-label="eBGP Peer">
          <li v-for="(peer,index) in filteredPeers" :key="peer.id" class="ebgp-peer-row" :class="{ selected: peer.id === selectedPeerId }">
            <button type="button" class="peer-pick" :aria-pressed="peer.id === selectedPeerId" :disabled="loading"
              @click="choose(peer.nodeId, peer.id, 'detail')" @keydown.down.prevent="focusPeer(index + 1)" @keydown.up.prevent="focusPeer(index - 1)">
              <span class="ebgp-peer-row-main">
                <strong>{{ peer.name }}</strong>
                <span class="status-pill" :class="protocolPresentation(dashboard, peer).className">{{ protocolPresentation(dashboard, peer).label }}</span>
              </span>
              <span class="ebgp-peer-row-meta"><code>{{ peer.address }}</code><span>AS{{ peer.asn }}</span></span>
              <span class="ebgp-peer-row-routes">
                <span v-for="family in enabledFamilies(peer)" :key="family">
                  {{ familyLabel(family) }}
                  <UiIcon name="inbound" :size="13" /><span class="visually-hidden">导入</span>{{ routeCount(peer, family, "imported") ?? "—" }}
                  <UiIcon name="outbound" :size="13" /><span class="visually-hidden">导出</span>{{ routeCount(peer, family, "exported") ?? "—" }}
                </span>
                <span v-if="!enabledFamilies(peer).length">{{ peer.session ? "未启用 Channel" : "未配置协议" }}</span>
              </span>
            </button>
            <div class="ebgp-peer-row-actions">
              <button type="button" :disabled="!routesAvailable(peer, dashboard)" @click="openRoutes(peer.id)">路由</button>
              <button type="button" :disabled="!peer.session" @click="openDetails(peer.id)">协议详情</button>
              <button type="button" :disabled="loading" @click="choose(peer.nodeId, peer.id, 'edit')">编辑配置</button>
            </div>
          </li>
        </ul>
      </section>

      <aside ref="detail" class="ebgp-peer-detail-panel" tabindex="-1" aria-label="Peer 会话详情">
        <button class="ebgp-mobile-back" type="button" @click="backToList"><UiIcon name="back" :size="16" />返回 Peer 列表</button>
        <PeerSessionDetail v-if="selectedPeer" :key="selectedPeer.id" :peer="selectedPeer" :node="node"
          @routes="openRoutes(selectedPeer.id)" @details="openDetails(selectedPeer.id)" @edit="focusEditor" />
        <div v-else class="ebgp-detail-empty">
          <UiIcon name="filter" :size="26" />
          <strong>{{ currentPeer ? "当前 Peer 被筛选隐藏" : "请选择一个 Peer" }}</strong>
          <span>{{ currentPeer ? "清除筛选后可继续查看该会话。" : "从列表选择一个 Peer 查看会话详情。" }}</span>
          <button v-if="mobileDetailVisible && narrow()" class="secondary-button" type="button" @click="clearFilters(); backToList()">清除筛选并返回</button>
        </div>
      </aside>
    </div>
  </section>
</template>

<style src="./overview.css"></style>
