<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { StaticRoutesResponse } from "@birdbox/contracts/api";

const props = defineProps<{
  result: StaticRoutesResponse | null;
  loading: boolean;
  error: string;
  empty: string;
  routeClass?: string;
}>();
const search = ref("");
const filtered = computed(() => {
  const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const routes = props.result?.routes ?? [];
  if (!words.length) return routes;
  return routes.filter(route => {
    const text = [route.prefix, route.summary, route.details].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
});
watch(() => props.result, () => { search.value = ""; });
</script>

<template>
  <p v-if="loading" role="status">正在查询路由…</p>
  <p v-else-if="error" role="alert">{{ error }}</p>
  <template v-else-if="result">
    <div class="runtime-result-summary">
      <p role="status">
        {{ result.table }} · {{ search.trim() ? filtered.length + ' / ' : '' }}{{ result.routes.length }} 条{{ result.truncated ? '（已截断，最多显示 ' + (result.limit || 200) + ' 条，请用目标 IP 缩小范围）' : '' }}
      </p>
      <input v-if="result.routes.length" v-model="search" type="search" autocomplete="off"
        aria-label="筛选已读取的路由" placeholder="筛选前缀、下一跳或属性">
    </div>
    <details v-for="(route, index) in filtered" :key="route.prefix + ':' + index"
      class="protocol-runtime-route" :class="routeClass">
      <summary><strong>{{ route.prefix }}</strong> {{ route.summary }}</summary>
      <pre>{{ route.details || '无更多详情' }}</pre>
    </details>
    <p v-if="!result.routes.length">{{ empty }}</p>
    <p v-else-if="!filtered.length">本次结果中没有匹配项。<button type="button" class="secondary-button compact-command" @click="search = ''">清除关键词</button></p>
  </template>
</template>
