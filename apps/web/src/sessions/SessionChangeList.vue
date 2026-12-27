<script setup lang="ts">
import type { sessionChanges } from "./session-changes";

defineProps<{ change: ReturnType<typeof sessionChanges>; reapply: boolean; textChanged: boolean }>();
</script>

<template>
  <section class="session-intent" aria-label="会话变更摘要">
    <p v-if="reapply" class="protocol-notice">表单未改 · {{ textChanged ? "生成文本有变化，请展开配置差异核对。" : "生成文本无变化。" }}预检未核实节点运行态。仅在需要重新同步当前节点时下发。</p>
    <dl v-if="change.rows.length">
      <div v-for="row in change.rows" :key="row.field">
        <dt>{{ row.field }}</dt>
        <dd><span>{{ row.previous }}</span> → <strong>{{ row.next }}</strong></dd>
      </div>
    </dl>
    <p v-if="change.broader.length" class="export-warning" role="alert">
      {{ change.broader.join(" / ") }} 导出范围扩大 · 未被前序策略拦截的路由都可能发布给此 Peer。请确认允许导出全部路由。
    </p>
    <p v-if="change.checkScope.length" class="export-warning" role="alert">
      {{ change.checkScope.join(" / ") }} 导出规则变化 · 请核对是否允许新增前缀。尚未核实实际导出条数。
    </p>
  </section>
</template>

<style scoped>
.session-intent { min-width: 0; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
dl { margin: 10px 0; border-block: 1px solid var(--line); }
dl > div { padding: 8px 0; display: grid; grid-template-columns: minmax(76px, 22%) 1fr; gap: 10px; }
dl > div + div { border-top: 1px solid var(--line); }
dt, dd span { color: var(--muted); }
dd { margin: 0; min-width: 0; }
.export-warning { border-radius: 8px; padding: 10px 12px; background: var(--amber-soft); color: var(--amber-text); }
</style>
