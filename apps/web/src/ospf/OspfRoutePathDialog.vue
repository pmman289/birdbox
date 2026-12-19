<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, toRef, useTemplateRef, watch } from "vue";
import type { RoutePathResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import type { EditorLink } from "./domain-draft";
import { traceRoutePath, type PathNode, type PathStep } from "./route-path";
import {
  groupParallelLinks, topologyLines, TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, type OspfNodePosition,
} from "./topology-geometry";
import { useTopologyViewport } from "./use-topology-viewport";

const props = defineProps<{
  initialNodeId: string;
  nodes: PathNode[];
  links: EditorLink[];
  positions: Record<string, OspfNodePosition>;
}>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const startNodeId = ref(props.initialNodeId);
const target = ref("");
const request = shallowRef<AbortController | null>(null);
const steps = shallowRef<PathStep[]>([]);
const error = ref("");
const names = computed(() => new Map(props.nodes.map(node => [node.id, node.name])));
const activeNodes = computed(() => new Set(steps.value.flatMap(step =>
  step.nextNodeId ? [step.nodeId, step.nextNodeId] : [step.nodeId])));
const {
  topologyScale, topologyPan, topologyPosition, centerTopologyView,
  zoomTopology, handleTopologyWheel, startTopologyPan, moveTopologyPan, stopTopologyPan,
} = useTopologyViewport(useTemplateRef<HTMLElement>("topologyCanvas"), toRef(props, "positions"));

const lines = computed(() => {
  const positions = topologyLines(groupParallelLinks(props.links), topologyPosition);
  const origins = new Map(steps.value.filter(step => step.linkId).map(step => [step.linkId, step.nodeId]));
  return props.links.map(link => {
    const line = positions.get(link.id)!;
    const origin = origins.get(link.id);
    const direction = origin === link.from ? 1 : -1;
    const angle = Math.atan2((line.y2 - line.y1) * direction, (line.x2 - line.x1) * direction);
    const middle = `${(line.x1 + line.x2) / 2} ${(line.y1 + line.y2) / 2}`;
    return { id: link.id, line, arrow: origin ? `translate(${middle}) rotate(${angle * 180 / Math.PI})` : null };
  });
});

function cancel(): void {
  request.value?.abort();
  request.value = null;
  steps.value = [];
  error.value = "";
}

async function query(): Promise<void> {
  if (request.value || !startNodeId.value || !target.value.trim()) return;
  cancel();
  const controller = new AbortController();
  request.value = controller;
  try {
    const result = await traceRoutePath({
      nodes: props.nodes, links: props.links, signal: controller.signal,
      startNodeId: startNodeId.value, target: target.value.trim(),
      read: (id, ip, signal) => api<RoutePathResponse>(
        `/api/nodes/${encodeURIComponent(id)}/route-path?target=${encodeURIComponent(ip)}`,
        { timeoutMs: 30_000, signal },
      ),
    });
    if (request.value !== controller) return;
    steps.value = result.steps;
    error.value = result.error;
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : "路径查询失败";
  } finally {
    if (request.value === controller) request.value = null;
  }
}

watch([startNodeId, target], cancel, { flush: "sync" });
onMounted(() => dialog.value?.showModal());
onBeforeUnmount(() => {
  cancel();
  dialog.value?.close();
});
</script>

<template>
  <dialog ref="dialog" class="route-dialog ospf-path-dialog" aria-labelledby="ospfPathDialogTitle" @cancel.prevent="emit('close')">
    <div class="route-dialog-shell">
      <header class="route-dialog-head">
        <div>
          <p class="eyebrow">OSPF PATH</p>
          <h2 id="ospfPathDialogTitle">OSPF 路径查询</h2>
          <span>{{ names.get(startNodeId) ?? "未选择开始节点" }} · 位置继承自 OSPF 拓扑</span>
        </div>
        <button class="icon-button" type="button" title="关闭" aria-label="关闭 OSPF 路径查询" @click="emit('close')">×</button>
      </header>
      <form class="route-path-form" @submit.prevent="query">
        <div class="route-path-fields">
          <label class="field">
            <span class="field-label">开始节点</span>
            <select v-model="startNodeId" required>
              <option value="" disabled>请选择节点</option>
              <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }} · {{ node.routerId }}</option>
            </select>
            <span class="field-hint">从所选节点的 BIRD 路由表开始逐跳查询</span>
          </label>
          <label class="field">
            <span class="field-label">目标 IP</span>
            <input v-model="target" type="text" inputmode="url" placeholder="例如 198.18.0.3 或 2001:db8::1" autocomplete="off" required />
            <span class="field-hint">支持 IPv4 和 IPv6 地址</span>
          </label>
        </div>
        <button class="primary-button" type="submit" :disabled="!!request || !startNodeId || !target.trim()">
          {{ request ? "正在查询" : "查询路径" }}
        </button>
      </form>
      <div v-if="error" class="route-dialog-state error ospf-path-error" role="alert">{{ error }}</div>
      <div v-else-if="request" class="route-dialog-state" role="status">
        <div class="route-loading-copy"><i aria-hidden="true"></i><span>正在查询经过的节点</span></div>
      </div>
      <div v-else-if="!steps.length" class="route-dialog-state">输入目标 IP 后查看路径拓扑</div>
      <div v-if="steps.length" class="ospf-path-topology" aria-label="OSPF 路径拓扑">
        <div class="ospf-path-viewport-tools" role="toolbar" aria-label="路径拓扑视口控制">
          <button class="icon-button" type="button" title="放大" aria-label="放大路径拓扑" @click="zoomTopology(.1)">＋</button>
          <button class="icon-button" type="button" title="缩小" aria-label="缩小路径拓扑" @click="zoomTopology(-.1)">－</button>
          <button class="icon-button" type="button" title="重置视口" aria-label="重置路径拓扑视口" @click="centerTopologyView">⟳</button>
          <span>{{ Math.round(topologyScale * 100) }}%</span>
        </div>
        <div
          ref="topologyCanvas" class="ospf-path-viewport" @wheel.prevent="handleTopologyWheel"
          @pointerdown="startTopologyPan" @pointermove="moveTopologyPan" @pointerup="stopTopologyPan"
          @pointercancel="stopTopologyPan" @lostpointercapture="stopTopologyPan"
        >
          <div
            class="ospf-path-world"
            :style="{ transform: `translate(${topologyPan.x}px, ${topologyPan.y}px) scale(${topologyScale})` }"
          >
            <svg :viewBox="`0 0 ${TOPOLOGY_WIDTH} ${TOPOLOGY_HEIGHT}`" role="img" aria-label="OSPF 路径拓扑">
              <line v-for="item in lines" :key="item.id" v-bind="item.line" class="ospf-path-link" :class="item.arrow ? 'active' : 'dim'" />
              <template v-for="item in lines" :key="item.id">
                <polygon v-if="item.arrow" :transform="item.arrow" points="9,0 -6,5 -6,-5" class="ospf-path-arrow" />
              </template>
            </svg>
            <div
              v-for="node in nodes" :key="node.id" class="ospf-path-node" :title="node.name"
              :class="activeNodes.has(node.id) ? 'active' : 'dim'"
              :style="{ left: `${topologyPosition(node.id).x}px`, top: `${topologyPosition(node.id).y}px` }"
            >
              <strong>{{ node.name }}</strong><small>{{ node.routerId }}</small>
            </div>
          </div>
        </div>
        <div class="ospf-path-legend">
          <span><i class="active" />经过路径</span>
          <span><i class="dim" />未经过节点或链路</span>
          <span><i class="arrow" />下一跳方向</span>
        </div>
      </div>
      <ol v-if="steps.length" class="ospf-path-step-list">
        <li v-for="(step, index) in steps" :key="step.nodeId">
          <strong>{{ index + 1 }}. {{ names.get(step.nodeId) ?? step.nodeId }}</strong>
          <span>{{ step.route.prefix }} · {{ step.route.summary }}</span>
          <span v-if="step.nextNodeId">→ {{ names.get(step.nextNodeId) ?? step.nextNodeId }}</span>
          <span v-else-if="error">查询停止</span>
          <span v-else>{{ step.route.nextHops[0]?.interface ? "直连接口" : "无下一跳" }}</span>
        </li>
      </ol>
    </div>
  </dialog>
</template>
