import { computed, reactive, ref, watch, type Ref } from "vue";
import type { DashboardResponse } from "@birdbox/contracts/api";
import { dispatchToast, type ResourceWorkspaceTarget } from "../shared/events";
import {
  activeResourceFilters, defaultResourceQuery, filterResourceItems, GLOBAL_SCOPE,
  paginateResourceItems, resourceListItems, type ResourceListQuery,
} from "../shared/resource-list";
import { resourceTabs } from "./resource-tabs";

/** Queries belong to their tabs. Agent selection belongs to inventory and
 * survives pagination and filters, but never a node removal or transport change. */
export function useResourceDirectory(dashboard: Readonly<Ref<DashboardResponse | null>>) {
  const activeTab = ref<ResourceWorkspaceTarget>("nodes");
  const active = computed(() => resourceTabs.find(tab => tab.id === activeTab.value) ?? resourceTabs[0]!);
  const queries = reactive(Object.fromEntries(resourceTabs.map(tab => [tab.id, defaultResourceQuery()])) as Record<ResourceWorkspaceTarget, ResourceListQuery>);
  const query = computed(() => queries[activeTab.value]);
  const inventory = computed(() => dashboard.value?.inventory);
  const nodes = computed(() => inventory.value?.nodes ?? []);
  const agents = computed(() => new Set(nodes.value.filter(node => node.transport === "agent").map(node => node.id)));
  const selected = ref(new Set<string>());
  const selectedNodeIds = computed(() => [...selected.value]);
  const selectedOnly = ref(false);
  const selecting = computed(() => selectedOnly.value && activeTab.value === "nodes");
  const listItems = computed(() => resourceListItems(inventory.value ?? null, activeTab.value, dashboard.value?.health.nodeStatuses));
  const filteredItems = computed(() => {
    const items = filterResourceItems(listItems.value, query.value);
    return selecting.value ? items.filter(item => selected.value.has(item.id)) : items;
  });
  const page = computed(() => paginateResourceItems(filteredItems.value, query.value.page, query.value.pageSize));
  const visibleIds = computed(() => page.value.items.map(item => item.id));
  const filterCount = computed(() => activeResourceFilters(query.value) + Number(selecting.value));
  const ordered = computed(() => activeTab.value === "defines" || activeTab.value === "functions");
  const matchingAgentIds = computed(() => filteredItems.value.filter(item => agents.value.has(item.id)).map(item => item.id));
  const pageAgentIds = computed(() => visibleIds.value.filter(id => agents.value.has(id)));
  const selectedOnPage = computed(() => pageAgentIds.value.filter(id => selected.value.has(id)).length);
  const offPageSelectionCount = computed(() => selected.value.size - selectedOnPage.value);
  const allPageAgentsSelected = computed(() => pageAgentIds.value.length > 0 && selectedOnPage.value === pageAgentIds.value.length);
  const somePageAgentsSelected = computed(() => !allPageAgentsSelected.value && selectedOnPage.value > 0);

  for (const tab of resourceTabs) watch(() => {
    const q = queries[tab.id];
    return [q.keyword, q.nodeId, q.status, q.family, q.type, q.sort, q.pageSize];
  }, () => { queries[tab.id].page = 1; }, { flush: "sync" });

  watch(selectedOnly, () => { queries.nodes.page = 1; }, { flush: "sync" });
  watch(() => page.value.page, value => { query.value.page = value; }, { flush: "sync" });
  watch(() => selected.value.size, size => { if (!size) selectedOnly.value = false; }, { flush: "sync" });
  watch(agents, ids => {
    selected.value = new Set(selectedNodeIds.value.filter(id => ids.has(id)));
  });
  watch(nodes, value => {
    const valid = new Set(value.map(node => node.id));
    for (const q of Object.values(queries)) {
      if (q.nodeId && q.nodeId !== GLOBAL_SCOPE && !valid.has(q.nodeId)) q.nodeId = "";
    }
  });
  watch(() => [activeTab.value, listItems.value, Boolean(inventory.value)] as const, ([kind, items], [previousKind, previous, previouslyLoaded]) => {
    if (kind !== previousKind || !previouslyLoaded || items.length <= previous.length) return;
    const previousIds = new Set(previous.map(item => item.id));
    const added = items.filter(item => !previousIds.has(item.id));
    if (added.length !== 1) return;
    const index = filteredItems.value.findIndex(item => item.id === added[0]!.id);
    if (index >= 0) query.value.page = Math.floor(index / page.value.pageSize) + 1;
    else dispatchToast("新资源在当前筛选条件下不可见，可重置筛选查看。");
  }, { flush: "post" });

  function resetFilters() {
    if (activeTab.value === "nodes") selectedOnly.value = false;
    Object.assign(query.value, defaultResourceQuery(), { pageSize: query.value.pageSize });
  }
  function togglePageAgents() {
    const next = new Set(selected.value);
    const clear = allPageAgentsSelected.value;
    for (const id of pageAgentIds.value) {
      if (clear) next.delete(id);
      else next.add(id);
    }
    selected.value = next;
  }
  function selectAllAgents() {
    selected.value = new Set([...selected.value, ...matchingAgentIds.value]);
  }
  function toggleNode(nodeId: string) {
    if (!agents.value.has(nodeId)) return;
    if (selected.value.has(nodeId)) selected.value.delete(nodeId);
    else selected.value.add(nodeId);
  }
  function clearSelectedNodes() {
    selected.value.clear();
    selectedOnly.value = false;
  }

  return {
    active, activeTab, agents, nodes, queries, query, ordered, listItems, filteredItems, filterCount, page, visibleIds,
    selectedOnly, selectedNodeIds, offPageSelectionCount, matchingAgentIds, pageAgentIds, somePageAgentsSelected,
    allPageAgentsSelected, resetFilters, toggleNode, togglePageAgents, selectAllAgents, clearSelectedNodes,
  };
}
