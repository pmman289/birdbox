<script setup lang="ts">
import { computed } from "vue";
import type { IbgpMember, ManagedNode } from "@birdbox/contracts/inventory";

const props = defineProps<{
  members: IbgpMember[];
  nodes: ManagedNode[];
  domain: string;
  removed: ReadonlySet<string>;
}>();
const emit = defineEmits<{ toggle: [id: string] }>();
const names = computed(() => new Map(props.nodes.map(node => [node.id, node.name])));

function toggle(id: string) {
  if (props.removed.has(id) || window.confirm(
    `从 iBGP 域“${props.domain}”移除成员“${names.value.get(id) ?? id}”（${id}）？\n保存并应用后生效。受管节点和其他域的配置将保留。`,
  )) emit("toggle", id);
}
</script>

<template>
  <section v-if="members.length" class="ibgp-isolated" aria-label="无连接的域成员">
    <h4>无连接的域成员</h4>
    <p>移除连接后仍保留成员。移出域需保存并应用，在此之前可以恢复成员或重新连接。</p>
    <ul>
      <li v-for="{ nodeId, address } in members" :key="nodeId">
        <div>
          <strong>{{ names.get(nodeId) ?? nodeId }}</strong>
          <span v-if="removed.has(nodeId)" role="status">待移除</span>
          <code>{{ nodeId }} · {{ address }}</code>
        </div>
        <button type="button" :class="removed.has(nodeId) ? 'secondary-button' : 'text-danger-button'"
          :aria-label="(removed.has(nodeId) ? '恢复成员 ' : '从域移除 ') + (names.get(nodeId) ?? nodeId)"
          @click="toggle(nodeId)">
          {{ removed.has(nodeId) ? "恢复成员" : "从域移除" }}
        </button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.ibgp-isolated { margin-top: 12px; border-top: 1px solid var(--line); font-size: 13px; line-height: 1.55; }
h4 { margin: 12px 0 4px; font-size: 14px; }
p { margin: 0 0 8px; color: var(--muted); }
ul { list-style: none; margin: 0; padding: 0; max-height: 19rem; overflow-y: auto; }
li { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; padding: 7px 4px; border-top: 1px solid var(--line); }
li > div { flex: 1 1 120px; min-width: 0; overflow-wrap: anywhere; }
code { display: block; font-size: 12px; color: var(--muted); }
span { margin-inline-start: 6px; color: var(--amber); }
button { min-height: 40px; }
</style>
