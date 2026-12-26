<script setup lang="ts">
import { computed } from "vue";
import type { OspfAreaOptions } from "@birdbox/contracts/inventory";
import OspfAreaEntries from "./OspfAreaEntries.vue";

defineProps<{ area: string; compact?: boolean }>();
const options = defineModel<OspfAreaOptions>();
type EntryKind = "networks" | "external" | "stubnets";

// A link can imply an area without an explicit options record. Opening it is
// read-only. The first actual edit creates the member's area configuration.
function field<K extends keyof OspfAreaOptions>(key: K) {
  return computed({
    get: () => options.value?.[key],
    set: (value: OspfAreaOptions[K]) => { options.value = { ...options.value, [key]: value }; },
  });
}
const stub = field("stub"), nssa = field("nssa"), translator = field("translator");
const defaultCost = field("defaultCost"), defaultCost2 = field("defaultCost2");
const defaultNssa = field("defaultNssa"), summary = field("summary"), stability = field("translatorStability");

function add(key: EntryKind) {
  options.value = { ...options.value, [key]: [...(options.value?.[key] ?? []), { prefix: "" }] };
}
function remove(key: EntryKind, index: number) {
  options.value = { ...options.value, [key]: options.value?.[key]?.filter((_, i) => i !== index) };
}
</script>

<template>
  <div class="ospf-area-compact-fields area-wide">
    <label class="checkbox-inline"><input v-model="stub" type="checkbox" /> Stub</label>
    <label class="checkbox-inline"><input v-model="nssa" type="checkbox" /> NSSA</label>
    <label class="checkbox-inline"><input v-model="translator" type="checkbox" /> Translator</label>
    <label class="field">Default Cost<input v-model.number="defaultCost" type="number" inputmode="numeric" min="1" /></label>
  </div>
  <OspfAreaEntries :options="options ?? {}" group="networks" @add="add" @remove="remove" />
  <component :is="compact ? 'details' : 'div'" class="area-wide" :class="{ 'ospf-area-advanced-details': compact }">
    <summary v-if="compact">Area 高级选项 · {{ area }}</summary>
    <div class="ospf-advanced-grid">
      <label class="checkbox-inline"><input v-model="defaultNssa" type="checkbox" /> Default NSSA</label>
      <label class="field">Summary<select v-model="summary"><option :value="null">默认</option><option :value="true">启用</option><option :value="false">禁用</option></select></label>
      <label class="field">Default Cost2<input v-model.number="defaultCost2" type="number" inputmode="numeric" min="1" /></label>
      <label class="field">Translator Stability<input v-model.number="stability" type="number" inputmode="numeric" min="1" /></label>
    </div>
    <OspfAreaEntries :options="options ?? {}" group="advanced" @add="add" @remove="remove" />
    <slot />
  </component>
</template>
