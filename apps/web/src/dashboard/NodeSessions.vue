<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { locateBird } from "../shared/events";
import UiIcon from "../shared/UiIcon.vue";
import { useDashboardStore } from "./dashboard-store";
import { enabledFamilies, familyLabel, protocolPresentation, routeCount, routesAvailable } from "./presentation";
import { isEbgpDashboardPeer } from "./peer-kind";

defineEmits<{ path: [] }>();
const { dashboard } = useDashboardStore();
const perPage = 12;
const page = ref(1);
const search = ref("");
const list = ref<HTMLElement>();
const peers = computed(() => dashboard.value?.peers.filter(isEbgpDashboardPeer) ?? []);
const filterable = computed(() => peers.value.length > perPage);
const filtered = computed(() => {
  if (!filterable.value || !search.value.trim()) return peers.value;
  const term = search.value.trim().toLowerCase();
  return peers.value.filter(peer =>
    [peer.name, peer.address, "AS" + peer.asn, peer.session?.protocolName].join(" ").toLowerCase().includes(term));
});
const last = computed(() => Math.max(1, Math.ceil(filtered.value.length / perPage)));
const rows = computed(() => filtered.value.slice((page.value - 1) * perPage, page.value * perPage).map(peer => ({
  peer, status: protocolPresentation(dashboard.value, peer), families: enabledFamilies(peer),
})));

function open(peerId: string, view: "routes" | "protocol-details"): void {
  window.dispatchEvent(new CustomEvent("birdbox:" + view + "-open", { detail: { peerId } }));
}

function turn(next: number): void {
  page.value = Math.min(Math.max(1, next), last.value);
  if (list.value) list.value.scrollTop = 0;
}
watch(search, () => turn(1));
watch(() => dashboard.value?.node?.id, () => { search.value = ""; turn(1); });
watch(last, value => { if (page.value > value) turn(value); });
</script>

<template>
  <div class="section-heading compact session-tools">
    <h2 id="inspectTitle"><UiIcon name="activity" :size="20" />节点会话</h2>
    <button v-if="dashboard?.node" class="secondary-button compact-command" type="button"
      @click="locateBird(dashboard.node.id, dashboard.selectedPeer?.session?.protocolName)"><UiIcon name="activity" :size="16" />BIRD 运维</button>
    <button class="secondary-button compact-command" type="button" :disabled="!dashboard?.node"
      title="从当前节点的 BIRD 路由表查询目标 IP 的下一跳路径"
      @click="$emit('path')"><UiIcon name="routes" :size="16" />查询路径</button>
  </div>
  <div v-if="filterable" class="runtime-search">
    <input type="search" v-model="search" aria-label="在节点会话中搜索" placeholder="查找 Peer、IP 或协议" maxlength="180">
    <span role="status">{{ page }} / {{ last }}</span>
    <button type="button" class="compact-icon" aria-label="上一页节点会话" :disabled="page <= 1" @click="turn(page - 1)">
      <UiIcon name="back" :size="14" />
    </button>
    <button type="button" class="compact-icon" aria-label="下一页节点会话" :disabled="page >= last" @click="turn(page + 1)">
      <UiIcon name="forward" :size="14" />
    </button>
  </div>
  <div class="protocol-table-wrap" ref="list">
    <table aria-label="节点 eBGP 会话运行状态">
      <thead>
        <tr><th scope="col">Peer 与地址</th><th scope="col">协议与状态</th><th scope="col">导入 / 导出路由</th></tr>
      </thead>
      <tbody>
        <tr v-if="!rows.length"><td colspan="3" class="empty-cell">{{ peers.length ? '没有匹配的会话' : '尚无远端 Peer' }}</td></tr>
        <tr v-for="{ peer, status, families } in rows" v-else :key="peer.id" class="protocol-row"
          :class="{ inspected: peer.id === dashboard?.selection.peerId }">
          <td><strong>{{ peer.name }}</strong><code>{{ peer.address }}</code></td>
          <td>
            <button v-if="peer.session" class="table-state-button" type="button"
              @click="open(peer.id, 'protocol-details')">
              <span class="visually-hidden">查看 {{ peer.name }} 的协议状态详情，</span>
              <span class="table-state" :class="status.className">{{ status.label }}</span>
            </button>
            <span v-else class="table-state">未配置</span>
            <code v-if="peer.session">{{ peer.session.protocolName }}</code>
          </td>
          <td>
            <button v-if="peer.session" class="route-summary-button" type="button"
              :disabled="!routesAvailable(peer, dashboard)"
              @click="open(peer.id, 'routes')">
              <span class="visually-hidden">查看 {{ peer.name }} 的路由明细，导入 / 导出</span>
              <span class="route-summary-copy">
                <span v-for="family in families" :key="family">
                  <b>{{ familyLabel(family) }}</b>
                  {{ routeCount(peer, family, "imported") ?? "—" }} / {{ routeCount(peer, family, "exported") ?? "—" }}
                </span>
                <span v-if="!families.length">未启用通道</span>
              </span>
              <UiIcon name="next" :size="15" />
            </button>
            <span v-else>—</span>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.runtime-search { display: flex; align-items: center; gap: 6px; margin-bottom: 12px; }
.runtime-search input { font-size: 13px; height: 34px; }
.runtime-search span { flex: none; min-width: 44px; text-align: center; color: var(--muted); font-size: 12px; }
.runtime-search button { width: 32px; height: 34px; }
.protocol-table-wrap th:first-child { width: 38%; }
.protocol-table-wrap th:last-child { width: 32%; }
.protocol-table-wrap :is(th, td) { padding-inline: 10px; }
.protocol-row.inspected { background-color: color-mix(in srgb, var(--accent-soft) 36%, var(--surface)); }
.protocol-row td > code { display: block; margin-top: 4px; color: var(--muted); }
.table-state-button { margin-left: -6px; }
.route-summary-button { padding: 6px; }
.route-summary-copy span { color: var(--ink-soft); font-size: 12px; }
.route-summary-copy b { color: var(--muted); font-size: 11px; font-weight: 500; }
@media (max-width: 700px) {
  .protocol-row { grid-template-columns: minmax(0, 1fr) minmax(92px, 40%); gap: 10px; }
  .protocol-row td:last-child { grid-column: 1 / -1; }
  .protocol-table-wrap .protocol-row td { padding: 0; }
  .route-summary-copy { display: flex; gap: 10px; flex-wrap: wrap; }
}
</style>
