<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { InventoryConflictState } from "./use-inventory-review";

defineProps<{ conflict: InventoryConflictState; directEdit?: boolean }>();
defineEmits<{ compare: []; accept: [saved: boolean] }>();
const panel = ref<HTMLElement>();
onMounted(() => panel.value?.scrollIntoView({ block: "nearest" }));
</script>

<template>
  <section ref="panel" class="protocol-notice route-conflict" aria-label="库存冲突对比">
    <strong>本地草稿已保留</strong>
    <button type="button" class="secondary-button" :disabled="conflict.loading" @click="$emit('compare')">
      {{ conflict.loading ? "正在读取库存…" : "加载最新版本并对比" }}
    </button>
    <p v-if="conflict.error" role="alert">{{ conflict.error }}</p>
    <template v-if="conflict.latest !== undefined && !conflict.loading">
      <details v-if="conflict.original"><summary>打开时的配置</summary><pre>{{ JSON.stringify(conflict.original, null, 2) }}</pre></details>
      <details v-if="conflict.latest" open><summary>服务端最新配置</summary><pre>{{ JSON.stringify(conflict.latest, null, 2) }}</pre></details>
      <p v-else-if="directEdit && conflict.original">这条记录已删除，请关闭编辑器并核对最新列表。</p>
      <p v-else>{{ conflict.original ? "此资源已被删除。保留草稿将创建新资源。" : "当前库存中没有这条记录。" }}</p>
      <div v-if="!directEdit || !conflict.original || conflict.latest">
        <button v-if="conflict.latest" type="button" class="secondary-button" @click="$emit('accept', true)">采用最新版本</button>
        <button type="button" class="primary-button" @click="$emit('accept', false)">{{ directEdit ? "保留草稿，继续编辑" : "保留草稿，重新预检" }}</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.route-conflict { display: grid; gap: 12px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.route-conflict > div { display: flex; flex-wrap: wrap; gap: 8px; }
.route-conflict pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto; }
.route-conflict button { justify-self: start; }
</style>
