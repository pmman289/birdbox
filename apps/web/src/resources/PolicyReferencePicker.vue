<script setup lang="ts">
import { computed, ref } from "vue";
import type { Inventory, PolicyCollection } from "@birdbox/contracts/inventory";

import {
  availablePolicySourceReferences, policySourceReferenceInsertion, type PolicyReferenceResource,
} from "../shared/policy-references";
import { resourceScopeLabel, resourceScopeShortLabel } from "../shared/resource-scope";

const props = defineProps<{
  inventory?: Inventory;
  collection: PolicyCollection;
  editingId: string | null;
  nodeIds: string[] | null;
  nodeNames: ReadonlyMap<string, string>;
}>();
const emit = defineEmits<{ insert: [resource: PolicyReferenceResource, kind: "define" | "function"] }>();
const search = ref("");

function describe(resource: PolicyReferenceResource, label: string | undefined, type: string, symbol = resource.name) {
  const scope = resourceScopeLabel(resource, props.nodeNames);
  const text = [resource.name, label, type, scope, resource.nodeIds ? "" : "global"].join(" ").toLocaleLowerCase();
  return { ...resource, label, type, symbol, text };
}

// Project the eligible definitions once per scope. Filtering and rendering
// can then reuse the same labels and signatures without per-row lookups.
const groups = computed(() => {
  const inventory = props.inventory;
  const available = availablePolicySourceReferences({
    inventory, collection: props.collection, currentId: props.editingId ?? "", nodeIds: props.nodeIds,
  });
  const defines = new Map(inventory?.defines.map(item => [item.id, item]));
  const functions = new Map(inventory?.functions.map(item => [item.id, item]));
  return [
    {
      kind: "define" as const, label: "Defines", resources: available.defines.map(item => {
        const source = defines.get(item.id);
        const type = source?.type === "cidr4" ? "IPv4 CIDR" : source?.type === "cidr6" ? "IPv6 CIDR" : "表达式 Define";
        const result = describe(item, source?.label, type);
        return { ...result, text: result.text + " " + (source?.type ?? "") };
      }),
    },
    {
      kind: "function" as const, label: "Functions", resources: available.functions.map(item => {
        const source = functions.get(item.id);
        const signature = source?.source.match(/^\s*function\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]*)\)/)?.[1]?.trim() ?? "";
        return describe(item, source?.label, item.callable ? "无参 Function" : "有参 Function", item.name + "(" + signature + ")");
      }),
    },
  ];
});
const referenceGroups = computed(() => {
  const terms = search.value.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return groups.value.map(group => ({
    ...group, resources: terms.length ? group.resources.filter(item => terms.every(term => item.text.includes(term))) : group.resources,
  })).filter(group => group.resources.length);
});
const referenceTotal = computed(() => groups.value.reduce((count, group) => count + group.resources.length, 0));
const referenceShown = computed(() => referenceGroups.value.reduce((count, group) => count + group.resources.length, 0));
</script>

<template>
  <div id="policySourceReferencePanel" class="code-references">
    <div class="code-reference-toolbar">
      <div class="code-reference-heading">
        <strong>可用资源</strong>
        <span id="policySourceReferenceCount">
          {{ search ? referenceShown + ' / ' + referenceTotal + ' 项' : referenceTotal + ' 项' }}
        </span>
      </div>
      <input id="policySourceReferenceSearch" v-model.trim="search" type="search" autocomplete="off"
        aria-label="搜索可用策略资源" placeholder="搜索名称、标识符或类型">
    </div>
    <div id="policySourceReferences" class="code-reference-groups" aria-live="polite">
      <section v-for="group in referenceGroups" :key="group.kind" class="code-reference-group" :aria-label="'可用 ' + group.label">
        <div class="code-reference-group-heading">
          <span class="code-reference-kind" :class="group.kind" aria-hidden="true">{{ group.kind === "function" ? "ƒ" : "D" }}</span>
          <strong>{{ group.label }}</strong><span>{{ group.resources.length }}</span>
        </div>
        <div class="code-reference-list">
          <button v-for="resource in group.resources" :key="resource.id" class="code-reference-button" type="button"
            :title="'插入 ' + policySourceReferenceInsertion(resource, group.kind)" @click="emit('insert', resource, group.kind)">
            <span class="code-reference-copy">
              <strong>{{ resource.label ?? resource.name }}</strong><code>{{ resource.symbol }}</code>
            </span>
            <span class="code-reference-meta">
              <span>{{ resource.type }}</span><span>{{ resourceScopeShortLabel(resource) }}</span>
            </span>
          </button>
        </div>
      </section>
      <span v-if="!referenceGroups.length" class="code-reference-empty">
        {{ referenceTotal ? "没有匹配的资源" : "当前作用域没有可用资源" }}
      </span>
    </div>
  </div>
</template>

<style scoped>
@media (max-width: 600px) {
  .code-reference-groups { grid-template-columns: minmax(0, 1fr); }
}
</style>
