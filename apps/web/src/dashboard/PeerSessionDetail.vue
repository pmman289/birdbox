<script setup lang="ts">
import { computed } from "vue";
import type { DashboardPeer } from "@birdbox/contracts/api";
import type { AddressFamily, ManagedNode } from "@birdbox/contracts/inventory";
import UiIcon from "../shared/UiIcon.vue";
import { useDashboardStore } from "./dashboard-store";
import { familyLabel, protocolPresentation, routeCount, routesAvailable } from "./presentation";
import SessionLink from "./SessionLink.vue";
import SessionControlButton from "./SessionControlButton.vue";

const props = defineProps<{ peer: DashboardPeer; node: ManagedNode }>();
const emit = defineEmits<{ routes: []; details: []; edit: [] }>();
const { dashboard, loading } = useDashboardStore();
const status = computed(() => protocolPresentation(dashboard.value, props.peer));
const canReadRoutes = computed(() => routesAvailable(props.peer, dashboard.value));
const families: AddressFamily[] = ["ipv4", "ipv6"];
const format = new Intl.NumberFormat("zh-CN");

function channelState(family: AddressFamily) {
  if (!props.peer.session?.channels[family]?.enabled) return "未启用";
  if (status.value.className === "disabled") return status.value.label;
  if (!dashboard.value?.runtime.reachable) return "不可达";
  if (props.peer.protocol?.configured === false) return "未加载";
  return props.peer.protocol?.channels?.[family]?.state || "等待运行";
}

function count(family: AddressFamily, direction: "imported" | "exported") {
  const value = routeCount(props.peer, family, direction);
  return value == null ? "—" : format.format(value);
}
</script>

<template>
  <div class="ebgp-detail-head">
    <div>
      <h3>{{ peer.name }}</h3>
      <div class="ebgp-detail-meta">
        <span>协议 <code>{{ peer.session?.protocolName ?? "未配置" }}</code></span>
        <span>{{ dashboard?.runtime.reachable ? dashboard.runtime.bird2 ? '节点可管理' : 'BIRD 不可用' : '节点不可达' }}</span>
      </div>
    </div>
    <span class="status-pill" :class="status.className">{{ status.label }}</span>
  </div>
  <SessionLink :peer="peer" :node="node" :established="status.className === 'established'" />
  <table class="channel-summary" aria-label="地址族路由统计">
    <thead><tr><th scope="col">地址族</th><th scope="col">通道状态</th>
      <th scope="col"><UiIcon name="inbound" :size="15" />导入路由</th>
      <th scope="col"><UiIcon name="outbound" :size="15" />导出路由</th>
    </tr></thead>
    <tbody>
      <tr v-for="family in families" :key="family">
        <th scope="row"><span :class="family">{{ familyLabel(family) }}</span></th>
        <td>{{ channelState(family) }}</td>
        <td>{{ count(family, "imported") }}</td>
        <td>{{ count(family, "exported") }}</td>
      </tr>
    </tbody>
  </table>
  <div class="ebgp-detail-actions">
    <button class="primary-button" type="button" :disabled="loading" @click="emit('edit')"><UiIcon name="edit" :size="16" />编辑配置</button>
    <button class="secondary-button" type="button" :disabled="!canReadRoutes" @click="emit('routes')"><UiIcon name="routes" :size="16" />查看路由</button>
    <button class="secondary-button" type="button" :disabled="!peer.session" @click="emit('details')"><UiIcon name="activity" :size="16" />协议详情</button>
    <div id="sessionControlApp"><SessionControlButton /></div>
  </div>
</template>
