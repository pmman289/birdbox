<script setup lang="ts">
import type { DashboardPeer } from "@birdbox/contracts/api";
import UiIcon from "../shared/UiIcon.vue";
import AddressText from "./AddressText.vue";
import { enabledFamilies, familyLabel, routeCount, type ProtocolPresentation } from "./presentation";

defineProps<{
  peer: DashboardPeer;
  presentation: ProtocolPresentation;
  selected: boolean;
  loading: boolean;
  routes: boolean;
}>();
defineEmits<{ select: []; edit: []; details: []; routes: []; move: [step: number] }>();
</script>

<template>
  <li class="ebgp-peer-row" :class="{ selected }">
    <button type="button" class="peer-pick" :aria-pressed="selected" :disabled="loading"
      @click="$emit('select')" @keydown.down.prevent="$emit('move', 1)" @keydown.up.prevent="$emit('move', -1)">
      <span class="ebgp-peer-row-main">
        <strong><UiIcon name="globe" :size="17" />{{ peer.name }}</strong>
        <span class="status-pill" :class="presentation.className">{{ presentation.label }}</span>
      </span>
      <span class="ebgp-peer-row-meta"><code><AddressText :address="peer.address" /></code><span>AS{{ peer.asn }}</span></span>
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
      <button type="button" :disabled="!routes" @click="$emit('routes')"><UiIcon name="routes" :size="14" />路由</button>
      <button type="button" :disabled="!peer.session" @click="$emit('details')"><UiIcon name="activity" :size="14" />协议详情</button>
      <button type="button" :disabled="loading" @click="$emit('edit')"><UiIcon name="edit" :size="14" />编辑配置</button>
    </div>
  </li>
</template>
