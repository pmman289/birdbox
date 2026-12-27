<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import UiIcon from "../shared/UiIcon.vue";
import type { ResourceWorkspaceTarget } from "../shared/events";
import {
  activeResourceFilters, familyResourceKinds, GLOBAL_SCOPE, resourceTypeOptions, scopedResourceKinds, type ResourceListQuery,
} from "../shared/resource-list";

type SelectKey = "nodeId" | "status" | "family" | "type";
interface Filter {
  key: SelectKey;
  control: string;
  label: string;
  placeholder: string;
  options: Array<{ value: string; label: string }>;
}

const props = defineProps<{ kind: ResourceWorkspaceTarget; nodes: ManagedNode[]; ordered: boolean; selectedOnly: boolean }>();
const query = defineModel<ResourceListQuery>({ required: true });
const emit = defineEmits<{ reset: [] }>();
const expanded = ref(false);
watch(() => props.kind, () => { expanded.value = false; });
const canReset = computed(() => !!activeResourceFilters(query.value) || query.value.sort !== "inventory" || props.selectedOnly);
const filters = computed<Filter[]>(() => {
  const { kind } = props;
  const fields: Filter[] = [];
  if (kind !== "nodes") {
    const options = props.nodes.map(node => ({ value: node.id, label: node.name }));
    if (scopedResourceKinds.has(kind)) options.unshift({ value: GLOBAL_SCOPE, label: "仅全局资源" });
    fields.push({ key: "nodeId", control: "resourceNodeFilter", label: "节点范围", placeholder: "全部节点", options });
  }
  if (kind !== "peers") fields.push({
    key: "status", control: "resourceStatusFilter", label: kind === "nodes" ? "连接状态" : "配置状态", placeholder: "全部状态",
    options: kind === "nodes"
      ? [{ value: "online", label: "在线" }, { value: "offline", label: "离线" }, { value: "unknown", label: "未检查" }, { value: "abnormal", label: "异常" }]
      : [{ value: "enabled", label: "已启用" }, { value: "disabled", label: "已停用" }],
  });
  if (familyResourceKinds.has(kind)) {
    const options = [{ value: "ipv4", label: "IPv4" }, { value: "ipv6", label: "IPv6" }];
    if (["directs", "kernels", "rpki"].includes(kind)) options.push({ value: "dual", label: "双栈" });
    fields.push({ key: "family", control: "resourceFamilyFilter", label: "地址族", placeholder: "全部地址族", options });
  }
  const type = resourceTypeOptions[kind];
  if (type) fields.push({ key: "type", control: "resourceTypeFilter", placeholder: kind === "nodes" ? "全部管理方式" : "全部类型", ...type });
  return fields;
});
const applied = computed(() => filters.value.flatMap(field => {
  const value = query.value[field.key];
  if (!value) return [];
  return [{ ...field, text: field.options.find(option => option.value === value)?.label ?? value }];
}));
const placeholders: Record<ResourceWorkspaceTarget, string> = {
  nodes: "名称、Router ID、IGP 或管理地址", peers: "名称、邻居地址或 ASN",
  defines: "名称、前缀、AS-SET 或 IRR 来源", statics: "名称、前缀、下一跳或路由表",
  directs: "名称、节点或接口", kernels: "名称、BIRD 或 Linux 路由表", pipes: "名称、主表或对端表",
  functions: "名称、节点或标识", filters: "名称、节点或标识",
  rpki: "名称、ROA 表、地址或文件", sourcePolicies: "名称、源 CIDR、出口或内核表",
};
function clear(field: Filter) {
  query.value[field.key] = "";
  expanded.value = true;
  void nextTick(() => document.getElementById(field.control)?.focus({ preventScroll: true }));
}
</script>

<template>
  <form class="resource-list-filters" :class="{ expanded }" role="search" aria-label="资源筛选" :style="{ '--filter-count': filters.length }" @submit.prevent>
    <label class="resource-search-field" for="resourceKeyword"><span class="filter-label">关键词</span>
      <span class="resource-search-input">
        <UiIcon name="search" :size="16" />
        <input id="resourceKeyword" v-model="query.keyword" type="search" autocomplete="off" :placeholder="placeholders[kind]">
      </span>
    </label>
    <label v-for="field in filters" :key="field.key" :for="field.control"><span class="filter-label">{{ field.label }}</span>
      <select :id="field.control" v-model="query[field.key]" :class="{ 'is-filtered': query[field.key] }">
        <option value="">{{ field.placeholder }}</option>
        <option v-for="option in field.options" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select>
    </label>
    <label class="resource-sort-field" for="resourceSort"><span class="filter-label">排序</span>
      <select id="resourceSort" v-model="query.sort" :class="{ 'is-filtered': query.sort !== 'inventory' }">
        <option value="inventory">{{ ordered ? '声明顺序' : '默认顺序' }}</option>
        <option value="name-asc">名称升序</option>
        <option value="name-desc">名称降序</option>
      </select>
    </label>
    <button class="secondary-button resource-filter-reset" type="button" :disabled="!canReset"
      title="重置筛选" aria-label="重置筛选" @click="emit('reset')">
      <UiIcon name="back" :size="15" />重置
    </button>
    <button type="button" class="secondary-button resource-filter-toggle" :aria-expanded="expanded" @click="expanded = !expanded">
      <UiIcon name="filter" :size="15" />{{ expanded ? '收起' : '筛选' }}
      <span v-if="applied.length || query.sort !== 'inventory'">{{ applied.length + Number(query.sort !== 'inventory') }}</span>
    </button>
    <div v-if="applied.length" class="applied-filters" role="group" aria-label="当前筛选条件">
      <button v-for="field in applied" :key="field.key" type="button" :aria-label="'清除' + field.label + '筛选 ' + field.text"
        :title="field.label + ' · ' + field.text" @click="clear(field)">
        <span>{{ field.text }}</span><UiIcon name="close" :size="14" />
      </button>
    </div>
  </form>
</template>
