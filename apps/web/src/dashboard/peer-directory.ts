import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import type { DashboardResponse } from "@birdbox/contracts/api";
import { isEbgpDashboardPeer } from "./peer-kind";
import { protocolPresentation } from "./presentation";

export type PeerStatus = "established" | "waiting" | "unconfigured" | "disabled" | "error";
type StatusFilter = "all" | "attention" | PeerStatus;
type ConfigFilter = "all" | "configured" | "unconfigured";
type SortMode = "priority" | "name" | "asn";
const priority = { error: 0, waiting: 1, established: 2, disabled: 3, unconfigured: 4 };
const byName = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const pageSize = 20;

/** Index only operator-facing fields. Compute live status once for each
 * peer per poll, independently of typing, sorting and page changes. */
export function indexPeers(snapshot: DashboardResponse | null) {
  return (snapshot?.peers ?? []).filter(isEbgpDashboardPeer).map(peer => {
    const presentation = protocolPresentation(snapshot, peer);
    const state: PeerStatus = presentation.className === "down" ? "error"
      : presentation.className === "unknown" ? "waiting" : presentation.className;
    const attention = state === "waiting" || state === "error";
    const text = [peer.name, peer.address, "AS" + peer.asn, peer.session?.protocolName ?? ""].join(" ").toLowerCase();
    return { peer, state, attention, text, presentation };
  });
}

export type PeerEntry = ReturnType<typeof indexPeers>[number];

export function peerMatches(
  items: readonly PeerEntry[], query: string, filter: StatusFilter, config: ConfigFilter, order: SortMode,
): PeerEntry[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return items.filter(item => {
    if (filter === "attention" ? !item.attention : filter !== "all" && item.state !== filter) return false;
    if (config !== "all" && Boolean(item.peer.session) !== (config === "configured")) return false;
    return terms.every(part => item.text.includes(part));
  }).sort((a, b) => {
    const rank = order === "priority" ? priority[a.state] - priority[b.state]
      : order === "asn" ? a.peer.asn - b.peer.asn : 0;
    return rank || byName.compare(a.peer.name, b.peer.name) || byName.compare(a.peer.id, b.peer.id);
  });
}

export function usePeerDirectory(
  dashboard: Ref<DashboardResponse | null>, selectedId: ComputedRef<string>,
) {
  const searchTerm = ref("");
  const statusFilter = ref<StatusFilter>("all");
  const configFilter = ref<ConfigFilter>("all");
  const order = ref<SortMode>("priority");
  const page = ref(1);
  const rows = computed(() => indexPeers(dashboard.value));
  const peers = computed(() => rows.value.map(item => item.peer));
  const sumByStatus = computed(() => {
    let established = 0;
    let attention = 0;
    for (const item of rows.value) {
      if (item.state === "established") established++;
      if (item.attention) attention++;
    }
    return { established, attention };
  });
  const filtersActive = computed(() => Boolean(searchTerm.value.trim()) || statusFilter.value !== "all" || configFilter.value !== "all");
  const filteredPeers = computed(() =>
    peerMatches(rows.value, searchTerm.value, statusFilter.value, configFilter.value, order.value));
  const selectedPosition = computed(() => filteredPeers.value.findIndex(item => item.peer.id === selectedId.value));
  const selectedPeer = computed(() => filteredPeers.value[selectedPosition.value]?.peer);
  const selectedPage = computed(() => Math.floor(selectedPosition.value / pageSize) + 1);
  const pages = computed(() => Math.max(1, Math.ceil(filteredPeers.value.length / pageSize)));
  const visible = computed(() => filteredPeers.value.slice((page.value - 1) * pageSize, page.value * pageSize));

  function clearFilters(): void {
    searchTerm.value = "";
    statusFilter.value = "all";
    configFilter.value = "all";
  }
  function revealSelection(): void {
    page.value = selectedPage.value || 1;
  }
  function movePage(target: number): void {
    page.value = Math.min(Math.max(target, 1), pages.value);
  }
  function moveFocus(index: number): number {
    const count = filteredPeers.value.length;
    if (!count) return -1;
    const offset = ((page.value - 1) * pageSize + index + count) % count;
    movePage(1 + Math.floor(offset / pageSize));
    return offset % pageSize;
  }
  watch([searchTerm, statusFilter, configFilter, order], () => movePage(1), { flush: "sync" });
  watch(pages, count => { if (page.value > count) movePage(count); });
  watch(selectedId, revealSelection, { immediate: true });
  return {
    searchTerm, statusFilter, configFilter, order, peers, rows, sumByStatus, filtersActive,
    filteredPeers, selectedPeer, selectedPage, visible, pages, page,
    clearFilters, movePage, moveFocus, revealSelection,
  };
}
