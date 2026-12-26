<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { SourcePolicyRuleInstruction } from "@birdbox/contracts/api";

const props = defineProps<{ rules: SourcePolicyRuleInstruction[]; title: string; tone?: "add" | "remove" }>();
const limit = ref(50);
const visible = computed(() => props.rules.slice(0, limit.value));
watch(() => props.rules, () => { limit.value = 50; });
</script>

<template>
  <section v-if="rules.length" class="source-rules" :class="tone" :aria-label="title">
    <h4>{{ title }} · {{ rules.length }} 条</h4>
    <ul>
      <li v-for="(rule, index) in visible" :key="index">
        <strong>{{ rule.kind === 'gateway' ? '网关例外' : '源地址' }}</strong>
        <code>{{ rule.source ?? rule.destination }}</code>
        <span>优先级 <code>{{ rule.priority }}</code></span>
        <span>路由表 <code>{{ rule.table === 254 ? 'main (254)' : rule.table }}</code></span>
        <span v-if="rule.kind === 'source' && rule.egressAddress">出口 <code>{{ rule.egressAddress }}</code></span>
      </li>
    </ul>
    <button v-if="visible.length < rules.length" type="button" class="secondary-button compact-command"
      @click="limit += 50">继续显示 {{ Math.min(50, rules.length - visible.length) }} 条</button>
  </section>
</template>

<style scoped>
.source-rules { margin-block: 12px; min-width: 0; text-align: start; }
h4 { font-size: 13px; margin: 0 0 6px; }
.add h4 { color: var(--positive); }
.remove h4 { color: var(--amber); }
ul { margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 6px; font-size: 12px; list-style: none; }
li { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; padding: 9px 10px; overflow-wrap: anywhere; }
li + li { border-top: 1px solid var(--line); }
span { color: var(--muted); }
code { color: var(--ink); }
li > code { margin-right: auto; }
button { margin-block: 6px; }
</style>
