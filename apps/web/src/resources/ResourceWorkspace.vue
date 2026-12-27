<script setup lang="ts">
import "./editors.css";
import { scrollBehavior } from "../shared/motion";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import type { ResourceEditKind, ResourceSelection, ResourceWorkspaceTarget } from "../shared/events";
import { MAX_BATCH_AGENTS } from "@birdbox/contracts/agent-upgrades";
import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";
import type { FollowReference } from "./resource-inspection";
import ResourceInspection from "./ResourceInspection.vue";
import ResourceTable from "./ResourceTable.vue";
import NodeEditorDialog from "./NodeEditorDialog.vue";
import PeerEditorDialog from "./PeerEditorDialog.vue";
import PolicyResourceDialog from "./PolicyResourceDialog.vue";
import SystemProtocolRuntimeDrawer from "./SystemProtocolRuntimeDrawer.vue";
import StaticRuntimeDrawer from "./StaticRuntimeDrawer.vue";
import StaticEditorDialog from "./StaticEditorDialog.vue";
import RpkiEditorDialog from "./RpkiEditorDialog.vue";
import RpkiRuntimeDrawer from "./RpkiRuntimeDrawer.vue";
import SourcePolicyTasks from "./SourcePolicyTasks.vue";
import SourcePolicyEditorDialog from "./SourcePolicyEditorDialog.vue";
import SourcePolicyRuntimeDrawer from "./SourcePolicyRuntimeDrawer.vue";
import PipeEditorDialog from "./PipeEditorDialog.vue";
import PipeRuntimeDrawer from "./PipeRuntimeDrawer.vue";
import SystemProtocolEditorDialog from "./SystemProtocolEditorDialog.vue";
import BatchAgentUpgradeDialog from "./BatchAgentUpgradeDialog.vue";
import ResourceListFilters from "./ResourceListFilters.vue";
import ResourceListPagination from "./ResourceListPagination.vue";
import { useResourceDirectory } from "./use-resource-directory";

import UiIcon from "../shared/UiIcon.vue";
import { resourceTabs as tabs } from "./resource-tabs";

const emit = defineEmits<{ follow: [action: FollowReference]; location: [value: ResourceSelection] }>();
const inspecting = ref<{ kind: ResourceWorkspaceTarget; id: string; keyword?: string }>();
const props = defineProps<{ selection?: ResourceSelection | null; inlinePolicy?: boolean }>();
const { dashboard, loading, loadGeneration } = useDashboardStore();
const {
  active, activeTab, agents, nodes, queries, query, ordered, listItems, filteredItems, filterCount, page, visibleIds,
  selectedOnly, selectedNodeIds, offPageSelectionCount, matchingAgentIds, pageAgentIds, somePageAgentsSelected,
  allPageAgentsSelected, resetFilters, toggleNode, togglePageAgents, selectAllAgents, clearSelectedNodes,
} = useResourceDirectory(dashboard);
function inspectRow(id: string) {
  inspecting.value = { kind: activeTab.value, id };
}
function editInspected() {
  const item = inspecting.value;
  inspecting.value = undefined;
  if (item) void nextTick(() => {
    window.dispatchEvent(new CustomEvent("birdbox:resource-edit", { detail: { kind: item.kind, id: item.id } }));
  });
}
watch([activeTab, inspecting], ([target, item]) => emit("location", { target, id: item?.id }), { immediate: true });
const needsNode = computed(() => ["peers", "statics", "directs", "kernels", "pipes", "rpki", "sourcePolicies"].includes(activeTab.value));
const allTypes = ref(false);
const vertical = ref(false);
const directory = ref<HTMLElement>();
const sectionHeading = ref<HTMLElement>();
let lastWidth = 0;
const orientation = new ResizeObserver(entries => {
  const width = entries[0]?.contentRect.width;
  if (!width || width === lastWidth) return;
  lastWidth = width;
  vertical.value = width >= 1060;
  if (vertical.value) allTypes.value = false;
  else if (!allTypes.value) void nextTick(() => revealTab("instant"));
});
// Keep the table headings available on each row in the narrow layout.
const columnLabels = computed(() => Object.fromEntries(
  active.value.columns.map((label, i) => ["--column-" + (i + 1), JSON.stringify(label)]),
));
const sourceTasks = ref<InstanceType<typeof SourcePolicyTasks> | null>(null);
const movePending = ref(false);
const tableWrap = ref<HTMLElement | null>(null);
const reorderDisabled = computed(() => Boolean(filterCount.value || query.value.sort !== "inventory" || movePending.value || loading.value));
const refreshError = ref("");
const resourceCounts = computed(() => {
  const inventory = dashboard.value?.inventory;
  return {
    nodes: inventory?.nodes.length ?? 0, peers: inventory?.peers.filter(peer => !peer.managedBy).length ?? 0,
    defines: inventory?.defines.length ?? 0, statics: inventory?.staticProtocols.length ?? 0,
    directs: inventory?.directProtocols.length ?? 0, kernels: inventory?.kernelProtocols.length ?? 0,
    pipes: inventory?.pipeProtocols?.length ?? 0, functions: inventory?.functions.length ?? 0,
    filters: inventory?.filters.length ?? 0, rpki: inventory?.rpki.length ?? 0, sourcePolicies: inventory?.sourcePolicies?.length ?? 0,
  };
});
// Count the whole collection, even when one of its shortcuts is active.
// Unknown health is distinct from a negative response.
const breakdown = computed(() => {
  const byFamily = activeTab.value === "peers";
  const labels = activeTab.value === "nodes"
    ? [["online", "在线"], ["offline", "离线"], ["unknown", "未检查"], ["abnormal", "异常"]] as const
    : byFamily ? [["ipv4", "IPv4"], ["ipv6", "IPv6"]] as const
      : [["enabled", "已启用"], ["disabled", "已停用"]] as const;
  const counts = new Map<string, number>();
  for (const item of listItems.value) {
    if (item.abnormal) counts.set("abnormal", (counts.get("abnormal") ?? 0) + 1);
    const key = byFamily ? item.families[0] : item.status;
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return labels.map(([key, label]) => ({ key, label, count: counts.get(key) ?? 0 }));
});
const shortcutField = computed(() => activeTab.value === "peers" ? "family" : "status");
const emptyTitle = computed(() => ({ nodes: '尚无受管节点', peers: '尚无 eBGP 远端', defines: '尚无 Define', statics: '尚无 Static 资源', directs: '尚无 Direct 资源', kernels: '尚无 Kernel 资源', pipes: '尚无 Pipe 资源', functions: '尚无 Function', filters: '尚无 Filter', rpki: '尚无 RPKI 来源', sourcePolicies: '尚无源地址出口映射' })[activeTab.value]);
watch(() => visibleIds.value.join(","), () => tableWrap.value?.scrollTo({ top: 0 }), { flush: "post" });
watch(loadGeneration, () => { refreshError.value = ""; });
function changePage(value: number): void {
  const next = Math.min(page.value.pageCount, Math.max(1, value));
  if (query.value.page === next) return;
  query.value.page = next;
  revealPage();
}
function revealPage(): void {
  void nextTick(() => {
    const table = tableWrap.value;
    if (table && table.getBoundingClientRect().top < 0) {
      table.scrollIntoView({ block: "start", behavior: "instant" });
    }
  });
}
async function refresh(): Promise<void> {
  if (loading.value) return;
  refreshError.value = "";
  try {
    await loadDashboard(dashboard.value?.node?.id, dashboard.value?.selectedPeer?.id);
  } catch (error) {
    refreshError.value = error instanceof Error ? error.message : "资源列表刷新失败";
  }
}

function openBatchUpgrade(): void {
  const nodeIds = selectedNodeIds.value.filter(id => agents.value.has(id));
  if (nodeIds.length && nodeIds.length <= MAX_BATCH_AGENTS) {
    window.dispatchEvent(new CustomEvent("birdbox:agent-batch-upgrade", { detail: { nodeIds } }));
  }
}

function revealTab(behavior: ScrollBehavior): HTMLButtonElement | undefined {
  const tab = directory.value?.querySelector<HTMLButtonElement>(".resource-tab.active");
  const strip = tab?.parentElement;
  if (tab && strip && !vertical.value && !allTypes.value) {
    strip.scrollTo({ left: tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2, behavior });
  }
  return tab ?? undefined;
}

function selectTab(target: ResourceWorkspaceTarget, focus = false): void {
  if (!focus) allTypes.value = false;
  inspecting.value = undefined;
  activeTab.value = target;
  void nextTick(() => {
    const tab = revealTab(scrollBehavior());
    if (tableWrap.value) tableWrap.value.scrollLeft = 0;
    if (focus) tab?.focus();
  });
}

function toggleShortcut(value: string): void {
  const field = shortcutField.value;
  query.value[field] = query.value[field] === value ? "" : value;
}

// A command may arrive before this lazily loaded workspace has mounted.
// Keep the requested tab as a prop so the first navigation cannot be lost.
const highlighted = ref(false);
let highlightTimer: number | undefined;
async function openResourceTab(target: ResourceWorkspaceTarget): Promise<void> {
  highlighted.value = false;
  if (highlightTimer !== undefined) window.clearTimeout(highlightTimer);
  selectTab(target);
  await nextTick();
  if (!directory.value || activeTab.value !== target) return;
  const heading = sectionHeading.value;
  if (!heading?.getClientRects().length) return;
  heading.focus({ preventScroll: true });
  highlighted.value = true;
  highlightTimer = window.setTimeout(() => { highlighted.value = false; }, 750);
}
watch(() => props.selection, async selection => {
  if (!selection) return;
  await openResourceTab(selection.target);
  if (selection !== props.selection || activeTab.value !== selection.target) return;
  if (selection.keyword !== undefined || selection.id) {
    resetFilters();
    const item = listItems.value.find(row => row.id === selection.id);
    query.value.keyword = selection.keyword ?? item?.label ?? "";
    if (selection.id && item) {
      inspecting.value = { kind: selection.target, id: item.id, keyword: selection.keyword };
    } else if (selection.id) {
      dispatchToast("当前目录中已找不到该资源，请刷新列表。", "error");
    }
  }
}, { immediate: true });

function handleTabSelect(event: CustomEvent<{ target: ResourceWorkspaceTarget }>): void {
  if (!document.querySelector("#policyResourceDialog[open]")) void openResourceTab(event.detail.target);
}

function create(kind: ResourceEditKind): void {
  window.dispatchEvent(new CustomEvent("birdbox:resource-create", { detail: { kind } }));
}

async function handleMove(collection: "defines" | "functions", id: string, direction: "up" | "down"): Promise<void> {
  if (reorderDisabled.value || activeTab.value !== collection || !dashboard.value) return;
  const inventoryRevision = dashboard.value.inventoryRevision ?? undefined;
  movePending.value = true;
  let applied = false;
  try {
    await api(`/api/${collection}/${encodeURIComponent(id)}/move`, {
      method: "POST",
      body: JSON.stringify({ direction, inventoryRevision }),
    });
    applied = true;
    const latest = await loadDashboard(dashboard.value?.node?.id, dashboard.value?.selectedPeer?.id);
    const index = latest?.inventory[collection].findIndex(item => item.id === id) ?? -1;
    if (index >= 0) dispatchToast(`已移至声明顺序第 ${index + 1} 位。`, "success");
  } catch (error) {
    if (applied) {
      dispatchToast("声明顺序已调整。列表刷新失败，请刷新后核对。", "error");
    } else if (error instanceof ApiError && error.code === "STATE_CONFLICT") {
      dispatchToast("库存已变化，未移动资源。请核对最新声明顺序。", "error");
      await refresh();
    } else {
      dispatchToast(error instanceof Error ? error.message : "资源顺序调整失败", "error");
      if (error instanceof ApiError && error.committed) await refresh();
    }
  } finally {
    movePending.value = false;
  }
}

function tabDomId(target: ResourceWorkspaceTarget): string {
  return `resource${target[0]?.toUpperCase() ?? ""}${target.slice(1)}Tab`;
}

const groupHeadings: Partial<Record<ResourceWorkspaceTarget, string>> = {
  nodes: "接入与定义", statics: "路由协议", functions: "策略与安全",
};

function rowsDomId(target: ResourceWorkspaceTarget): string {
  const names: Record<ResourceWorkspaceTarget, string> = {
    nodes: "managementNodeRows",
    peers: "managementPeerRows",
    defines: "managementDefineRows",
    statics: "managementStaticRows",
    directs: "managementDirectRows",
    kernels: "managementKernelRows",
    pipes: "managementPipeRows",
    functions: "managementFunctionRows",
    filters: "managementFilterRows",
    rpki: "managementRPKIRows",
    sourcePolicies: "managementSourcePolicyRows",
  };
  return names[target];
}

function moveTab(event: KeyboardEvent, index: number): void {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0
    : event.key === "End" ? tabs.length - 1
      : (index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) + tabs.length) % tabs.length;
  const target = tabs[next];
  if (target) selectTab(target.id, true);
}

onMounted(() => {
  if (directory.value?.parentElement) orientation.observe(directory.value.parentElement);
  window.addEventListener("birdbox:resource-tab-select", handleTabSelect);
});
onBeforeUnmount(() => {
  orientation.disconnect();
  if (highlightTimer !== undefined) window.clearTimeout(highlightTimer);
  window.removeEventListener("birdbox:resource-tab-select", handleTabSelect);
});
</script>

<template>
  <div ref="directory" class="resource-directory">
    <div class="resource-header">
      <h2>资源管理</h2>
      <button v-if="!vertical" type="button" class="type-switch" :aria-expanded="allTypes"
        :aria-label="allTypes ? '收起分类' : '全部分类'" :title="allTypes ? '收起分类' : '全部分类'"
        aria-controls="resourceTypes" @click="allTypes ? selectTab(activeTab) : allTypes = true">
        <UiIcon :name="allTypes ? 'close' : 'grid'" :size="17" /><span>{{ allTypes ? "收起分类" : "全部分类" }}</span>
      </button>
    </div>
    <nav id="resourceTypes" class="resource-tabs" :class="{ expanded: allTypes }" role="tablist" aria-label="资源类型"
      :aria-orientation="vertical ? 'vertical' : 'horizontal'" @keydown.esc="allTypes && selectTab(activeTab)">
      <template v-for="(tab, index) in tabs" :key="tab.id">
        <span v-if="groupHeadings[tab.id]" class="resource-tab-group" aria-hidden="true">{{ groupHeadings[tab.id] }}</span>
        <button :id="tabDomId(tab.id)" class="resource-tab"
          :class="{ active: activeTab === tab.id }" type="button" role="tab"
          :aria-selected="activeTab === tab.id" :aria-controls="`resource-${tab.id}`" :data-resource-tab="tab.id"
          :tabindex="activeTab === tab.id ? 0 : -1" @click="selectTab(tab.id)" @keydown="moveTab($event, index)">
          <UiIcon :name="tab.icon" :size="17" />{{ tab.label }}<span v-if="dashboard" class="resource-tab-count">{{ resourceCounts[tab.id] }}</span>
        </button>
      </template>
    </nav>
  </div>
  <section :id="`resource-${active.id}`" class="resource-section resource-panel" :class="{ 'resource-highlight': highlighted }" role="tabpanel" :aria-labelledby="tabDomId(active.id)">
    <div class="section-heading compact">
      <h3 ref="sectionHeading" tabindex="-1">{{ active.title }} <span v-if="dashboard" class="protocol-count">{{ listItems.length }}</span></h3>
      <div class="resource-heading-actions">
        <button class="secondary-button" type="button" title="刷新列表" aria-label="刷新列表" :aria-busy="loading" :disabled="loading" @click="refresh">
          <UiIcon name="refresh" :size="16" /><span>{{ loading ? '刷新中…' : '刷新列表' }}</span>
        </button>
        <button class="primary-button" type="button" :aria-label="'+ ' + active.addLabel"
          :disabled="!dashboard || (needsNode && !nodes.length)" @click="create(active.id)">
          <UiIcon name="plus" :size="16" />{{ active.addLabel }}
        </button>
      </div>
      <div v-if="listItems.length" class="resource-breakdown" role="group" aria-label="按资源总数快速筛选">
        <button v-for="part in breakdown" :key="part.key" type="button"
          :class="part.key" :aria-pressed="query[shortcutField] === part.key"
          :title="part.key === 'abnormal' ? '离线、BIRD 不可用或会话异常的节点，同一节点仅计一次' : query[shortcutField] === part.key ? '清除此筛选' : '仅看' + part.label"
          :aria-label="`${part.label} ${part.count} 项，筛选${part.label}资源`" @click="toggleShortcut(part.key)">
          {{ part.label }} <strong>{{ part.count }}</strong>
        </button>
      </div>
    </div>
    <SourcePolicyTasks ref="sourceTasks" :active="active.id === 'sourcePolicies'" :inventory-revision="dashboard?.inventoryRevision ?? 0" />
    <div class="resource-list-card" :class="{ 'refreshing': loading }">
      <ResourceListFilters v-model="queries[active.id]" :kind="active.id" :nodes="nodes"
        :ordered="ordered" :selected-only="active.id === 'nodes' && selectedOnly" @reset="resetFilters" />
      <div v-if="refreshError" class="resource-error" role="alert">
        <UiIcon name="warning" :size="16" /><span>{{ refreshError }}{{ dashboard ? '。保留上次读取的列表。' : '' }}</span>
        <button class="secondary-button compact-command" type="button" :disabled="loading" @click="refresh">重试</button>
      </div>
      <div v-if="filterCount" class="resource-results-toolbar">
        <p role="status">
          筛选结果 {{ filteredItems.length }} 项 / 全部 {{ listItems.length }} 项
          <span class="resource-filter-count">{{ filterCount }} 个筛选条件</span>
        </p>
      </div>
      <p v-if="ordered" class="resource-order-hint">
        序号为真实声明顺序。{{ filterCount || query.sort !== 'inventory' ? '清除筛选并选择“声明顺序”后，可使用上移、下移调整。' : '上移、下移会调整全局声明顺序，支持跨页移动。' }}
      </p>
      <div v-if="active.id === 'nodes' && agents.size" class="resource-select-controls">
        <label class="resource-page-selection">
          <input type="checkbox" :checked="allPageAgentsSelected" :indeterminate="somePageAgentsSelected"
            :disabled="!pageAgentIds.length" @change="togglePageAgents">选择本页 Agent
        </label>
        <button class="resource-select-action" type="button" :disabled="!matchingAgentIds.length || selectedOnly"
          @click="selectAllAgents">选择全部筛选结果（{{ matchingAgentIds.length }} 个 Agent）</button>
      </div>
      <div v-if="active.id === 'nodes' && selectedNodeIds.length" class="resource-selection-toolbar has-selection">
        <span class="selection-count" role="status">已选 {{ selectedNodeIds.length }} 个<span> · 跨页保留<span v-if="offPageSelectionCount">（{{ offPageSelectionCount }} 个不在本页）</span></span></span>
        <button class="resource-select-action" type="button" :aria-pressed="selectedOnly"
          @click="selectedOnly = !selectedOnly">仅看已选</button>
        <button class="resource-select-action" type="button" @click="clearSelectedNodes">清除选择</button>
        <span v-if="selectedNodeIds.length > MAX_BATCH_AGENTS" class="field-error" role="alert">每批最多 {{ MAX_BATCH_AGENTS }} 个 Agent，请减少选择或分批升级。</span>
        <button class="compact-command resource-batch primary-button" type="button" :disabled="!selectedNodeIds.length || selectedNodeIds.length > MAX_BATCH_AGENTS" @click="openBatchUpgrade"><UiIcon name="arrowUp" :size="15" />批量升级 Agent</button>
      </div>
      <div ref="tableWrap" class="resource-table-wrap" :class="{ 'is-empty': !page.total }"
        :aria-busy="loading || movePending" tabindex="0" aria-label="可滚动的资源列表">
        <table :class="active.tableClass" :style="columnLabels" :aria-label="`${active.label}资源列表`">
          <thead><tr><th v-for="column in active.columns" :key="column" scope="col">{{ column }}</th></tr></thead>
          <tbody :id="rowsDomId(active.id)" :key="active.id + '-' + page.page">
            <tr v-if="!page.total">
              <td :colspan="active.columns.length" class="resource-empty-cell">
                <div data-testid="resource-list-empty">
                  <UiIcon :name="listItems.length ? 'search' : active.icon" :size="26" />
                  <strong>{{ !dashboard ? loading ? '正在加载资源…' : '尚未取得资源列表' : listItems.length ? '未找到匹配的资源' : emptyTitle }}</strong>
                  <p v-if="loading && !dashboard">请稍候，正在获取资源列表。</p>
                  <p v-else-if="!dashboard">请检查控制器连接并刷新列表。</p>
                  <template v-else-if="listItems.length">
                    <p>尝试调整关键词或筛选条件。</p>
                    <button class="secondary-button compact-command" type="button" @click="resetFilters">清除全部筛选</button>
                  </template>
                  <template v-else-if="needsNode && !nodes.length">
                    <p>请先添加受管节点，再配置{{ active.label }}。</p>
                    <button class="secondary-button" type="button" @click="selectTab('nodes')">前往受管节点</button>
                  </template>
                  <p v-else>点击“{{ active.addLabel }}”开始配置。</p>
                </div>
              </td>
            </tr>
            <ResourceTable v-else @inspect="inspectRow" :kind="active.id" :items="page.items" :reorder-disabled="reorderDisabled"
              :selected-node-ids="selectedNodeIds" @toggle-node="toggleNode" @move="handleMove" />
          </tbody>
        </table>
      </div>
      <ResourceListPagination :key="active.id" :page="page.page" :page-size="page.pageSize" :page-count="page.pageCount" :total="page.total" :start="page.start" :end="page.end" @page="changePage" @size="query.pageSize = $event; revealPage()" />
    </div>
  </section>
  <NodeEditorDialog @tasks="sourceTasks?.open()" />
  <PeerEditorDialog />
  <ResourceInspection v-if="inspecting" :target="inspecting" @back="inspecting = undefined" @edit="editInspected" />
  <PolicyResourceDialog :hidden-by-session="inlinePolicy" @follow="emit('follow', $event)" />
  <StaticEditorDialog />
  <StaticRuntimeDrawer />
  <SystemProtocolRuntimeDrawer />
  <RpkiEditorDialog />
  <RpkiRuntimeDrawer />
  <SourcePolicyEditorDialog @tasks="sourceTasks?.open($event)" @committed="sourceTasks?.refresh($event)" />
  <SourcePolicyRuntimeDrawer />
  <SystemProtocolEditorDialog />
  <PipeEditorDialog />
  <PipeRuntimeDrawer />
  <BatchAgentUpgradeDialog />
</template>

<style src="./directory.css"></style>
