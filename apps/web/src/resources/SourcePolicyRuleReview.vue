<script setup lang="ts">
import type { SourcePolicyRuleChange } from "@birdbox/contracts/api";
import { managementLabels } from "./source-policy-plans";
import SourcePolicyRuleList from "./SourcePolicyRuleList.vue";

defineProps<{ changes: SourcePolicyRuleChange[]; names: ReadonlyMap<string, string> }>();
</script>

<template>
  <section aria-label="系统规则变更" class="source-rule-review">
    <h4>系统规则变更</h4>
    <p>以下为各节点的规则净变化。已有手工任务仍需核对，提交后请以最新任务为准。</p>
    <details v-for="(change, index) in changes" :key="change.nodeId" :open="index === 0">
      <summary>
        <strong>{{ names.get(change.nodeId) ?? change.nodeId }}</strong> · {{ managementLabels[change.management] }}
        <span>移除 {{ change.removeRules.length }} 条 · 新增 {{ change.addRules.length }} 条<template
          v-if="change.retainedCount !== undefined"> · 保留 {{ change.retainedCount }} 条 · 应用后 {{ change.retainedCount + change.addRules.length }} 条</template></span>
      </summary>
      <p v-if="!change.addRules.length && !change.removeRules.length">此节点的系统规则没有变化。</p>
      <p v-else-if="change.management === 'agent'">应用时由 Agent 同步系统规则并持久化。</p>
      <p v-else class="source-manual-warning">应用后需手工核对系统规则和持久化配置。旧规则可能继续影响流量出口。</p>
      <SourcePolicyRuleList title="移除规则" tone="remove" :rules="change.removeRules" />
      <SourcePolicyRuleList title="新增规则" tone="add" :rules="change.addRules" />
    </details>
  </section>
</template>
<style scoped>
.source-rule-review { margin: 16px 0; color: var(--ink); line-height: 1.6; overflow-wrap: anywhere; }
h4, p { margin: 4px 0; }
p { font-size: 12px; color: var(--muted); }
.source-manual-warning { color: var(--amber); }
details { padding: 4px 10px; margin-top: 8px; border: 1px solid var(--line); border-radius: 6px; }
summary { padding: 7px 0; cursor: pointer; font-size: 13px; }
summary span { display: block; color: var(--muted); font-size: 12px; }
</style>
