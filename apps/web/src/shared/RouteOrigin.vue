<script setup lang="ts">
import { computed } from "vue";
import type { RouteDetail } from "@birdbox/contracts/api";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { routeSource } from "./route-evidence";

const props = defineProps<{ route: RouteDetail; nodeId: string }>();
defineEmits<{ open: [id: string] }>();
const { dashboard } = useDashboardStore();
const name = computed(() => routeSource(props.route));
const origin = computed(() => dashboard.value?.inventory.staticProtocols.find(item =>
  item.name === name.value && item.nodeId === props.nodeId));
const forwarding = computed(() => {
  const resource = origin.value;
  const action = resource?.routeActions?.[props.route.prefix] ??
    resource?.routes?.find(item => item.prefix === props.route.prefix) ?? resource?.action;
  return typeof action === "string" ? action : action?.type;
});
</script>

<template>
  <div class="route-origin">
    <span>来源协议 {{ name || "未识别" }}</span>
    <details v-if="origin">
      <summary>查看 Static 配置 · {{ origin.label || origin.name }}</summary>
      <p>库存配置 · {{ origin.name }} · {{ origin.enabled ? "已启用" : "已停用" }} · {{ origin.table?.name || (origin.family === "ipv4" ? "master4" : "master6") }}</p>
      <p>{{ route.prefix }} · {{ forwarding || "请核对源配置" }}</p>
      <button type="button" class="secondary-button compact-command" @click="$emit('open', origin.id)">定位源配置</button>
    </details>
  </div>
</template>

<style scoped>
.route-origin { font-size: 12px; color: var(--ink-soft); overflow-wrap: anywhere; }
.route-origin details { margin-top: 6px; }
.route-origin summary { cursor: pointer; color: var(--accent); }
</style>
