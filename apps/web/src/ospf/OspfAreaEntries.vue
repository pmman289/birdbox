<script setup lang="ts">
import { computed, nextTick } from "vue";
import type { OspfAreaOptions } from "@birdbox/contracts/inventory";

const sections = [
  { key: "networks", title: "Networks", example: "192.0.2.0/24" },
  { key: "external", title: "External", example: "198.51.100.0/24" },
  { key: "stubnets", title: "Stubnet", example: "203.0.113.0/24" },
] as const;
type SectionKey = typeof sections[number]["key"];
type Entry = NonNullable<OspfAreaOptions["external"]>[number] & NonNullable<OspfAreaOptions["stubnets"]>[number];

const props = defineProps<{ options: OspfAreaOptions; group: "networks" | "advanced" }>();
const emit = defineEmits<{
  add: [key: SectionKey];
  remove: [key: SectionKey, index: number];
}>();
const groups = computed(() => sections.filter(({ key }) => (key === "networks") === (props.group === "networks")));

function entries(key: SectionKey): Entry[] {
  return props.options[key] ?? [];
}

async function add(key: SectionKey, event: Event): Promise<void> {
  const group = (event.currentTarget as HTMLElement).closest(".ospf-area-entry-group");
  emit("add", key);
  await nextTick();
  group?.querySelector<HTMLInputElement>(".ospf-area-entry-row:last-child input")?.focus();
}
</script>

<template>
  <div class="ospf-area-entry-groups">
    <div v-for="group in groups" :key="group.key" class="ospf-area-entry-group">
      <div class="ospf-subheading">
        <strong>{{ group.title }}</strong>
        <button type="button" class="secondary-button compact-button" :aria-label="'添加 ' + group.title" @click="add(group.key, $event)">＋ 添加</button>
      </div>
      <div v-for="(item, index) in entries(group.key)" :key="index" class="ospf-area-entry-row">
        <label class="field area-wide">前缀<input v-model="item.prefix" :placeholder="group.example" /></label>
        <label v-if="group.key === 'external'" class="field">
          Tag<input v-model.number="item.tag" type="number" inputmode="numeric" min="0" max="4294967295" />
        </label>
        <label v-if="group.key === 'stubnets'" class="field">
          Cost<input v-model.number="item.cost" type="number" inputmode="numeric" min="1" max="16777215" />
        </label>
        <label class="checkbox-inline"><input v-model="item.hidden" type="checkbox" /> Hidden</label>
        <label v-if="group.key === 'stubnets'" class="checkbox-inline"><input v-model="item.summary" type="checkbox" /> Summary</label>
        <button type="button" class="text-danger-button" :aria-label="'删除 ' + group.title + ' 第 ' + (index + 1) + ' 条'" @click="emit('remove', group.key, index)">删除</button>
      </div>
    </div>
  </div>
</template>
