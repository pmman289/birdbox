<script setup lang="ts">
import { MAX_TOPOLOGY_SCALE, MIN_TOPOLOGY_SCALE } from "./geometry";
import UiIcon from "../shared/UiIcon.vue";

defineProps<{
  protocol: "ibgp" | "ospf";
  scale: number;
  minimum?: number;
  nodes: ReadonlyArray<{ id: string; name: string }>;
  links: ReadonlyArray<{ id: string; label: string }>;
  choosing: boolean;
  first: string | null;
}>();
const emit = defineEmits<{ zoom: [delta: number]; center: []; locate: [nodeId: string]; edit: [id: string] }>();

function locate(event: Event): void {
  const select = event.currentTarget as HTMLSelectElement;
  if (select.value.startsWith("node:")) emit("locate", select.value.slice(5));
  else if (select.value.startsWith("link:")) emit("edit", select.value.slice(5));
  select.value = "";
}
function manageNodes() {
  window.dispatchEvent(new CustomEvent("birdbox:workspace-resource-open", { detail: { target: "nodes" } }));
}
</script>

<template>
  <div v-if="nodes.length < 2" class="topology-empty" :class="{ single: nodes.length === 1 }">
    <span>{{ nodes.length ? "还需一个节点才能连线" : "暂无受管节点" }}</span>
    <button class="secondary-button" type="button" @click="manageNodes">管理节点</button>
  </div>
  <div class="topology-controls">
    <div v-if="nodes.length" class="topology-locator">
      <UiIcon :name="choosing ? 'link' : 'search'" :size="15" />
      <select :aria-label="choosing ? '选择连接端点' : '定位节点或编辑连接'" @change="locate">
        <option value="" disabled selected>{{ choosing ? "选择端点" : links.length ? "节点与连接" : "定位节点" }}</option>
        <optgroup v-if="!choosing && links.length" label="编辑已有连接">
          <option v-for="link in links" :key="link.id" :value="'link:' + link.id">{{ link.label }}</option>
        </optgroup>
        <optgroup :label="choosing ? '选择端点' : '定位节点'">
          <option v-for="node in nodes" :key="node.id" :value="'node:' + node.id" :disabled="choosing && first === node.id">{{ node.name }}</option>
        </optgroup>
      </select>
    </div>
    <div class="topology-zoom" :class="protocol + '-topology-zoom'" role="group" aria-label="拓扑缩放">
      <button type="button" :disabled="scale <= (minimum ?? MIN_TOPOLOGY_SCALE)" aria-label="缩小拓扑" title="缩小" @click="emit('zoom', -0.1)"><UiIcon name="minus" :size="16" /></button>
      <span aria-live="polite" aria-atomic="true">{{ Math.round(scale * 100) }}%</span>
      <button type="button" :disabled="scale >= MAX_TOPOLOGY_SCALE" aria-label="放大拓扑" title="放大" @click="emit('zoom', 0.1)"><UiIcon name="plus" :size="16" /></button>
      <button type="button" aria-label="重置视图，适应全部节点" title="适应全部节点，保留布局" @click="emit('center')"><UiIcon name="fit" :size="16" /></button>
    </div>
  </div>
</template>

<style src="./topology.css"></style>
