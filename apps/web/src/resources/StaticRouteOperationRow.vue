<script setup lang="ts">
import UiIcon from "../shared/UiIcon.vue";
import type { StaticRouteFilterOperation } from "@birdbox/contracts/inventory";

const props = defineProps<{ operation: StaticRouteFilterOperation; index: number; total: number; pageOnly?: boolean; noTarget?: boolean }>();
const emit = defineEmits<{
  update: [operation: StaticRouteFilterOperation];
  remove: [];
  move: [direction: "up" | "down"];
  applyAll: [];
}>();

function defaultOperation(type: StaticRouteFilterOperation["type"]): StaticRouteFilterOperation {
  if (type === "community") return { type, list: "standard", operation: "add", value: [65000, 100] };
  if (type === "prepend") return { type, asn: 65000, count: 1 };
  return { type: "set", attribute: "preference", value: 100 };
}

function changeType(event: Event): void {
  const target = event.target as HTMLSelectElement;
  emit("update", defaultOperation(target.value as StaticRouteFilterOperation["type"]));
}

function changeSetAttribute(event: Event): void {
  if (props.operation.type !== "set") return;
  const attribute = (event.target as HTMLSelectElement).value;
  if (attribute === "bgp_origin") emit("update", { type: "set", attribute, value: "igp" });
  else emit("update", { type: "set", attribute: attribute as "preference" | "igp_metric" | "bgp_local_pref" | "bgp_med", value: 100 });
}

function updateSetValue(event: Event): void {
  if (props.operation.type !== "set") return;
  if (props.operation.attribute === "bgp_origin") {
    const value = (event.target as HTMLSelectElement).value as "igp" | "egp" | "incomplete";
    emit("update", { ...props.operation, value });
  } else {
    emit("update", { ...props.operation, value: (event.target as HTMLInputElement).valueAsNumber });
  }
}

function changeCommunityList(event: Event): void {
  if (props.operation.type !== "community") return;
  const list = (event.target as HTMLSelectElement).value as "standard" | "large";
  const value = list === "large" ? [65000, 1, 2] : [65000, 100];
  emit("update", props.operation.operation === "empty" ? { ...props.operation, list } : { ...props.operation, list, value });
}

function changeCommunityOperation(event: Event): void {
  if (props.operation.type !== "community") return;
  const operation = (event.target as HTMLSelectElement).value as "add" | "delete" | "empty";
  if (operation === "empty") emit("update", { type: "community", list: props.operation.list, operation });
  else emit("update", {
    type: "community",
    list: props.operation.list,
    operation,
    value: "value" in props.operation ? [...props.operation.value] : props.operation.list === "large" ? [65000, 1, 2] : [65000, 100],
  });
}

function updateCommunityPart(partIndex: number, event: Event): void {
  if (props.operation.type !== "community" || props.operation.operation === "empty") return;
  const value = [...props.operation.value];
  value[partIndex] = (event.target as HTMLInputElement).valueAsNumber;
  emit("update", { ...props.operation, value });
}

function updatePrepend(field: "asn" | "count", event: Event): void {
  if (props.operation.type !== "prepend") return;
  emit("update", { ...props.operation, [field]: (event.target as HTMLInputElement).valueAsNumber });
}
</script>

<template>
  <div class="static-filter-operation-row" :data-static-operation-index="index">
    <code class="static-filter-operation-index">{{ index + 1 }}</code>
    <label>快捷操作
      <select :value="operation.type" :aria-label="`第 ${index + 1} 项快捷操作`" @change="changeType">
        <option value="set">设置属性</option><option value="community">Community</option><option value="prepend">AS prepend</option>
      </select>
    </label>
    <div class="static-filter-operation-fields">
      <template v-if="operation.type === 'set'">
        <label>属性
          <select :value="operation.attribute" :aria-label="`第 ${index + 1} 项属性`" @change="changeSetAttribute">
            <option value="preference">Preference</option><option value="igp_metric">IGP Metric</option><option value="bgp_local_pref">BGP Local Pref</option><option value="bgp_med">BGP MED</option><option value="bgp_origin">BGP Origin</option>
          </select>
        </label>
        <label>值
          <select v-if="operation.attribute === 'bgp_origin'" :value="operation.value" :aria-label="`第 ${index + 1} 项值`" @change="updateSetValue"><option value="igp">IGP</option><option value="egp">EGP</option><option value="incomplete">INCOMPLETE</option></select>
          <input v-else :value="operation.value" type="number" inputmode="numeric" min="0" max="4294967295" required :aria-label="`第 ${index + 1} 项值`" @input="updateSetValue">
        </label>
      </template>
      <template v-else-if="operation.type === 'community'">
        <label>Community 类型
          <select :value="operation.list" :aria-label="`第 ${index + 1} 项 Community 类型`" @change="changeCommunityList"><option value="standard">Standard</option><option value="large">Large</option></select>
        </label>
        <label>Community 动作
          <select :value="operation.operation" :aria-label="`第 ${index + 1} 项 Community 动作`" @change="changeCommunityOperation"><option value="add">add</option><option value="delete">delete</option><option value="empty">empty</option></select>
        </label>
        <template v-if="operation.operation !== 'empty'">
          <label v-for="(part, partIndex) in operation.value" :key="partIndex">
            第 {{ partIndex + 1 }} 段
            <input :value="part" type="number" inputmode="numeric" min="0" :max="operation.list === 'large' ? 4294967295 : 65535" required :aria-label="`第 ${index + 1} 项 Community 第 ${partIndex + 1} 段`" @input="updateCommunityPart(partIndex, $event)">
          </label>
        </template>
      </template>
      <template v-else>
        <label>ASN
          <input :value="operation.asn" type="number" inputmode="numeric" min="1" max="4294967295" required :aria-label="`第 ${index + 1} 项 ASN`" @input="updatePrepend('asn', $event)">
        </label>
        <label>次数
          <input :value="operation.count" type="number" inputmode="numeric" min="1" max="20" required :aria-label="`第 ${index + 1} 项次数`" @input="updatePrepend('count', $event)">
        </label>
      </template>
    </div>
    <div class="static-filter-operation-actions">
      <button type="button" class="compact-icon" :title="pageOnly ? '应用到本页 CIDR' : '应用到全部条目'" :disabled="noTarget" :aria-label="`应用第 ${index + 1} 项到${pageOnly ? '本页 CIDR' : '全部条目'}`" @click="emit('applyAll')"><UiIcon name="copy" :size="15" /></button>
      <button type="button" class="compact-icon" title="上移" :aria-label="`上移第 ${index + 1} 项`" :disabled="index === 0" @click="emit('move', 'up')"><UiIcon name="arrowUp" :size="15" /></button>
      <button type="button" class="compact-icon" title="下移" :aria-label="`下移第 ${index + 1} 项`" :disabled="index === total - 1" @click="emit('move', 'down')"><UiIcon name="arrowDown" :size="15" /></button>
      <button type="button" class="compact-icon" title="删除" :aria-label="`删除第 ${index + 1} 项`" @click="emit('remove')"><UiIcon name="close" :size="15" /></button>
    </div>
  </div>
</template>

<style scoped>
.static-filter-operation-row {
  min-width: 0;
  display: grid;
  grid-template-columns: 24px minmax(130px, .65fr) minmax(0, 2fr);
  align-items: start;
  gap: 10px;
  padding-block: 12px;
  border-bottom: 1px solid var(--line);
}
.static-filter-operation-index { color: var(--muted); font: 12px var(--font-mono); padding-top: 31px; }
.static-filter-operation-row label { display: grid; gap: 6px; min-width: 0; font-size: 12px; color: var(--ink-soft); }
.static-filter-operation-fields { display: grid; min-width: 0; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(114px, 100%), 1fr)); }
.static-filter-operation-actions { grid-column: 2 / -1; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.static-filter-operation-actions button { width: 34px; height: 34px; padding: 0; }
.static-filter-operation-actions button:last-child { color: var(--red); }
@container (max-width: 560px) {
  .static-filter-operation-row { grid-template-columns: 18px minmax(0, 1fr); }
  .static-filter-operation-fields { grid-column: 2; }
}
</style>
