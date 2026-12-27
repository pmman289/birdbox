<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ResourceWorkspaceTarget } from "../shared/events";
import { scrollBehavior } from "../shared/motion";
import UiIcon from "../shared/UiIcon.vue";
import { useDashboardStore } from "./dashboard-store";
import { usePeerDirectory } from "./peer-directory";
import PeerTopology from "./PeerTopology.vue";
import PeerDirectoryRow from "./PeerDirectoryRow.vue";
import { routesAvailable } from "./presentation";
import PeerSessionDetail from "./PeerSessionDetail.vue";

const props = defineProps<{
  select: (nodeId: string | null, peerId: string | null) => Promise<boolean>;
  stale: boolean;
  error: string;
}>();
const { dashboard, loading, updatedAt } = useDashboardStore();
const topology = ref<InstanceType<typeof PeerTopology>>();
const mobileDetailVisible = ref(false);
const detail = ref<HTMLElement>();
const peerList = ref<HTMLElement>();
const nodes = computed(() => dashboard.value?.inventory.nodes ?? []);
const node = computed(() => dashboard.value?.node ?? null);
const selectedPeerId = computed(() => dashboard.value?.selection.peerId ?? "");
const currentPeer = computed(() => dashboard.value?.selectedPeer);
const {
  searchTerm, statusFilter, configFilter, order, peers, rows, sumByStatus, filtersActive,
  filteredPeers, selectedPeer, selectedPage, visible, pages, page, clearFilters,
  movePage, moveFocus, revealSelection,
} = usePeerDirectory(dashboard, selectedPeerId);
const updatedAtLabel = computed(() => updatedAt.value === null
  ? "尚未刷新"
  : (props.stale ? "上次更新 " : "更新于 ") + new Date(updatedAt.value).toLocaleTimeString("zh-CN", { hour12: false }));

watch(() => node.value?.id, () => {
  clearFilters();
  revealSelection();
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

async function choose(nodeId: string, peerId: string | null, action: "list" | "detail" | "edit" | "map", reset = false) {
  const unchanged = nodeId === node.value?.id && peerId === selectedPeerId.value;
  if (!unchanged && !await props.select(nodeId, peerId)) return;
  await nextTick();
  if (node.value?.id !== nodeId || (peerId && peerId !== selectedPeerId.value)) return;
  if (action === "map") topology.value?.close();
  if (reset) clearFilters();
  revealSelection();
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
  const target = nodeId === node.value?.id ? peerId ?? (selectedPeerId.value || null) : peerId;
  return choose(nodeId, target, peerId ? "detail" : "list", true);
}

async function backToList() {
  mobileDetailVisible.value = false;
  await nextTick();
  const selected = peerList.value?.querySelector<HTMLElement>(".selected .peer-pick");
  selected?.focus({ preventScroll: true });
  selected?.scrollIntoView({ block: "nearest", behavior: scrollBehavior() });
}

function focusPeer(index: number) {
  const local = moveFocus(index);
  void nextTick(() => peerList.value?.querySelectorAll<HTMLButtonElement>(".peer-pick")[local]?.focus());
}

function turnPage(target: number) {
  movePage(target);
  void nextTick(() => {
    const list = peerList.value;
    if (!list) return;
    list.scrollTop = 0;
    const first = list.querySelector<HTMLButtonElement>(".peer-pick");
    first?.focus({ preventScroll: true });
    if (narrow()) first?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
  });
}

function locatePeer() {
  clearFilters();
  revealSelection();
  void backToList();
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

const targetHidden = computed(() => !!currentPeer.value && selectedPage.value !== page.value);
defineExpose({ jumpTo, locatePeer, targetHidden });
</script>

<template>
  <section class="ebgp-overview-section" aria-labelledby="ebgpOverviewTitle" :aria-busy="loading">
    <div class="overview-heading">
      <div class="overview-title">
        <div>
          <h2 id="ebgpOverviewTitle">Peer 会话总览</h2>
          <span class="updated-at"><UiIcon name="clock" :size="14" />{{ loading ? "正在更新…" : updatedAtLabel }}</span>
        </div>
        <button v-if="peers.length" class="secondary-button topology-trigger" type="button"
          aria-haspopup="dialog" :disabled="loading" @click="topology?.open()">
          <UiIcon name="topology" :size="17" />Peer 拓扑
        </button>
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

    <PeerTopology v-if="node && peers.length" ref="topology" :node="node" :entries="rows"
      :selected-id="selectedPeerId" :loading="loading" :stale="stale" :error="error" @select="choose(node.id, $event, 'map', true)" />
    <div v-if="node && dashboard && (!dashboard.runtime.reachable || !dashboard.runtime.bird2)" class="node-diagnostic" role="status">
      <UiIcon name="warning" :size="17" />
      <div>
        <strong>{{ node.name }} {{ dashboard.runtime.reachable ? '未检测到 BIRD 2' : '不可达' }}</strong>
        <span>{{ dashboard.runtime.error || '请检查节点和 BIRD 服务。' }}</span>
      </div>
      <button type="button" class="secondary-button" @click="openResource('nodes')">管理节点</button>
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
            <input id="ebgpPeerSearch" v-model="searchTerm" type="search" placeholder="搜索名称、地址、ASN 或协议名" maxlength="180">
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
            <select v-if="peers.length > 1" v-model="order" id="ebgpSort" aria-label="Peer 排序方式">
              <option value="priority">异常优先</option>
              <option value="name">名称排序</option>
              <option value="asn">ASN 排序</option>
            </select>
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
          <PeerDirectoryRow v-for="({ peer, presentation }, index) in visible" :key="peer.id"
            :peer="peer" :presentation="presentation" :loading="loading" :selected="peer.id === selectedPeerId"
            :routes="routesAvailable(peer, dashboard)"
            @select="choose(peer.nodeId, peer.id, 'detail')" @edit="choose(peer.nodeId, peer.id, 'edit')"
            @move="step => focusPeer(index + step)" @routes="openRoutes(peer.id)" @details="openDetails(peer.id)" />
        </ul>
        <div v-if="pages > 1" class="peer-pagination" role="group" aria-label="Peer 列表分页">
          <span role="status">第 {{ page }} / {{ pages }} 页</span>
          <button v-if="selectedPage && selectedPage !== page" type="button" class="locate-peer" @click="locatePeer">定位当前</button>
          <button type="button" class="compact-icon" aria-label="上一页 Peer" :disabled="page <= 1" @click="turnPage(page - 1)"><UiIcon name="back" :size="15" /></button>
          <button type="button" class="compact-icon" aria-label="下一页 Peer" :disabled="page >= pages" @click="turnPage(page + 1)"><UiIcon name="forward" :size="15" /></button>
        </div>
      </section>

      <aside ref="detail" class="ebgp-peer-detail-panel" tabindex="-1" aria-label="Peer 会话详情">
        <button class="ebgp-mobile-back" type="button" @click="backToList"><UiIcon name="back" :size="16" />返回 Peer 列表</button>
        <PeerSessionDetail v-if="selectedPeer" :key="selectedPeer.id" :peer="selectedPeer" :node="node" :stale="stale"
          @routes="openRoutes(selectedPeer.id)" @details="openDetails(selectedPeer.id)" @edit="focusEditor" />
        <div v-else class="ebgp-detail-empty">
          <UiIcon name="filter" :size="26" />
          <strong>{{ currentPeer ? "当前 Peer 被筛选隐藏" : "请选择一个 Peer" }}</strong>
          <span>{{ currentPeer ? "清除筛选后可继续查看该会话。" : "从列表选择一个 Peer 查看会话详情。" }}</span>
          <button v-if="currentPeer" class="secondary-button" type="button" @click="locatePeer">定位当前会话</button>
        </div>
      </aside>
    </div>
  </section>
</template>

<style src="./overview.css"></style>
