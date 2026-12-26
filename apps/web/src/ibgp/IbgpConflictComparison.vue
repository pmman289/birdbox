<script setup lang="ts">
import { computed } from "vue";
import type { BgpSession, IbgpDomain } from "@birdbox/contracts/inventory";
import { compareDomains } from "./domain-comparison";

const props = defineProps<{
  local: IbgpDomain;
  latest?: IbgpDomain;
  sessions: Record<string, BgpSession>;
  saved: BgpSession[];
  pending: boolean;
}>();
defineEmits<{ rebase: [useLatest: boolean] }>();
const comparison = computed(() => compareDomains(props.local, props.latest, props.sessions, props.saved));
const changed = computed(() => comparison.value.connections.filter(edge => edge.changed));
const groups = computed(() => [
  { key: "domain", title: "域与成员", rows: comparison.value.rows, open: true },
  ...comparison.value.connections.map(edge => ({ key: "edge-" + edge.id, rows: edge.rows, open: edge.changed,
    title: "邻接 " + edge.id + (edge.changed ? " · 有差异" : " · 可见参数一致") })),
]);
</script>

<template>
  <section class="ibgp-comparison" aria-label="iBGP 草稿与最新配置对比">
    <p v-if="!latest">当前域已从服务端移除。保留本地草稿时将按新域预检，需要重新填写认证凭据。</p>
    <p v-else>有 {{ changed.length }} 条邻接存在可见差异。保留本地草稿会用本地配置重新预检，可能移除仅在服务端存在的连接。</p>
    <p>密码、认证密钥和手写源码已隐藏。请另外核对这些字段。</p>
    <div class="ibgp-comparison-body">
      <details v-for="group in groups" :key="group.key" :open="group.open">
        <summary>{{ group.title }}</summary>
        <dl>
          <div v-for="row in group.rows" :key="row.label" :class="{ changed: row.changed }">
            <dt>{{ row.label }}<strong v-if="row.changed">不同</strong></dt>
            <dd><small>本地草稿</small>{{ row.local }}</dd>
            <dd><small>服务端最新</small>{{ row.latest }}</dd>
          </div>
        </dl>
      </details>
    </div>
    <button class="secondary-button" type="button" :disabled="pending" @click="$emit('rebase', true)">采用最新配置</button>
    <button class="secondary-button" type="button" :disabled="pending" @click="$emit('rebase', false)">保留本地草稿并重新预检</button>
  </section>
</template>
<style scoped>
.ibgp-comparison { font-size: 13px; line-height: 1.6; }
.ibgp-comparison-body { container-type: inline-size; max-height: 52svh; overflow: auto; border-block: 1px solid var(--line); margin-block: 10px; }
details { margin-block: 4px; }
summary { padding-block: 8px; font-weight: 600; cursor: pointer; }
dl, dd { margin: 0; }
dl > div { display: grid; gap: 6px 14px; grid-template-columns: minmax(0, .8fr) repeat(2, minmax(0, 1fr)); padding: 8px; border-top: 1px solid var(--line); }
dt { align-self: center; font-weight: 600; }
small { display: block; color: var(--muted); font-size: 11px; }
.changed { background: var(--surface-soft); }
.changed strong { font-size: 11px; margin-left: 6px; color: var(--amber); }
@container (max-width: 600px) {
  dl > div { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  dt { grid-column: 1 / -1; }
}
</style>
