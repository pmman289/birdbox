<script setup lang="ts">
import { useTemplateRef } from "vue";
import { credentialSafeSummary } from "@birdbox/contracts/credential-fields";
import type { domainSelection, rebaseDomain } from "./domain-draft";
import type { absentMembers } from "./domain-topology";

defineProps<{
  message: string;
  pending: boolean;
  comparison: ReturnType<typeof domainSelection> | null;
  baseline: ReturnType<typeof rebaseDomain> | null;
  local: unknown;
  missing: ReturnType<typeof absentMembers>;
  names: ReadonlyMap<string, string>;
}>();
defineEmits<{ compare: []; adopt: [source: "active" | "draft"]; keep: [] }>();
const compareButton = useTemplateRef<HTMLButtonElement>("compareButton");
function focus() {
  compareButton.value?.focus({ preventScroll: true });
  compareButton.value?.scrollIntoView({ block: "center" });
}
defineExpose({ focus });
</script>
<template>
  <section class="ospf-conflict-panel" role="alert" aria-label="OSPF 版本冲突">
    <p>{{ message }} 本地草稿仍保留。</p>
    <button ref="compareButton" class="secondary-button" :disabled="pending" type="button" @click="$emit('compare')">{{ pending ? '正在读取…' : '加载最新版本并对比' }}</button>
    <div v-if="comparison" class="ospf-conflict-comparison">
      <div v-if="missing.ids.size" class="ospf-missing-members">
        <strong>最新库存中缺少 {{ missing.ids.size }} 个节点</strong>
        <ul>
          <li v-for="id in missing.ids" :key="id">{{ names.get(id) ?? id }} · {{ id }}</li>
        </ul>
        <strong>关联链路 {{ missing.links.length }} 条</strong>
        <ul v-if="missing.links.length">
          <li v-for="link in missing.links" :key="link.id">
            {{ names.get(link.from) ?? link.from }} ({{ link.localInterface }}) ↔ {{ names.get(link.to) ?? link.to }} ({{ link.remoteInterface }})
          </li>
        </ul>
        <p>继续使用本地草稿前，需移除以上节点配置和链路。其余本地修改会保留。</p>
      </div>
      <details v-if="comparison.applied || !comparison.draft" open><summary>服务端最新配置</summary><pre>{{ comparison.domain ? credentialSafeSummary(comparison.domain) : '此域尚未应用或已被删除' }}</pre></details>
      <details v-if="comparison.draft" open><summary>服务端已保存草稿</summary><pre>{{ credentialSafeSummary(comparison.draft.domain) }}</pre></details>
      <details><summary>我的草稿</summary><pre>{{ credentialSafeSummary(local) }}</pre></details>
      <p v-if="baseline?.baseline">保留本地修改时，未重新输入的密码将沿用{{ baseline.stored ? '服务端已保存草稿' : '最新生效配置' }}中的值。</p>
      <button v-if="comparison.applied || !comparison.draft" class="secondary-button" type="button" :disabled="pending" @click="$emit('adopt', 'active')">采用最新配置</button>
      <button v-if="comparison.draft" class="secondary-button" type="button" :disabled="pending" @click="$emit('adopt', 'draft')">采用已保存草稿</button>
      <button class="secondary-button" type="button" :disabled="pending" @click="$emit('keep')">{{ missing.ids.size ? "移除缺失节点和关联链路并重新预检" : "保留草稿并重新预检" }}</button>
    </div>
  </section>
</template>
<style scoped>
.ospf-missing-members, .ospf-conflict-comparison > p { flex-basis: 100%; }
.ospf-missing-members { color: var(--ink-soft); border-inline-start: 3px solid var(--amber); padding-inline: 12px; }
.ospf-missing-members ul { margin: 6px 0 10px; padding-inline-start: 18px; }
.ospf-missing-members strong { color: var(--amber); }
</style>
