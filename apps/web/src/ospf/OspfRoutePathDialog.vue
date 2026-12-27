<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import type { RoutePathResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import type { EditorLink } from "./domain-draft";
import { traceRoutePath, type PathNode, type PathStep } from "./route-path";
import {
  groupParallelLinks, projectPosition, topologyLines, TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, type OspfNodePosition,
} from "./topology-geometry";
import { useTopologyViewport } from "../topology/use-topology-viewport";
import RouterGlyph from "../topology/RouterGlyph.vue";
import UiIcon from "../shared/UiIcon.vue";
import { routeAddress, routeOutcome, checkTime } from "../shared/route-evidence";
import { locateStatic } from "../shared/events";
import RouteOrigin from "../shared/RouteOrigin.vue";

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
const notice = ref("");
const retryable = ref(false);
const invalid = computed(() => !!target.value.trim() && !routeAddress(target.value.trim()));
const names = computed(() => new Map(props.nodes.map(node => [node.id, node.name])));
const activeNodes = computed(() => new Set(steps.value.flatMap(step =>
  step.nextNodeId ? [step.nodeId, step.nextNodeId] : [step.nodeId])));
const stepNumbers = computed(() => new Map(steps.value.map((step, index) => [step.nodeId, index + 1])));
const {
  scale: topologyScale, position: topologyPosition, center: centerTopologyView,
  zoom: zoomTopology, viewportEvents, worldStyle, gridStyle,
} = useTopologyViewport(useTemplateRef<HTMLElement>("topologyCanvas"), compact =>
  new Map(Object.entries(props.positions).map(([id, point]) => [id, projectPosition(point, compact)])));

const lines = computed(() => {
  const positions = topologyLines(groupParallelLinks(props.links), topologyPosition);
  // A loop can cross the same link twice, once from each endpoint.
  const origins = new Map<string, Set<string>>();
  for (const step of steps.value) {
    if (!step.linkId) continue;
    const seen = origins.get(step.linkId) ?? new Set<string>();
    seen.add(step.nodeId);
    origins.set(step.linkId, seen);
  }
  return props.links.map(link => {
    const line = positions.get(link.id)!;
    const seen = origins.get(link.id);
    const dx = line.x2 - line.x1;
    const dy = line.y2 - line.y1;
    const arrows = Array.from(seen ?? [], origin => {
      const reverse = origin === link.to;
      const ratio = seen?.size === 2 ? (reverse ? .4 : .6) : .5;
      const angle = Math.atan2(dy, dx) * 180 / Math.PI + (reverse ? 180 : 0);
      return `translate(${line.x1 + ratio * dx} ${line.y1 + ratio * dy}) rotate(${angle})`;
    });
    return { id: link.id, line, reverse: seen?.has(link.to), arrows };
  });
});

function cancel(): void {
  request.value?.abort();
  request.value = null;
  steps.value = [];
  error.value = "";
  notice.value = "";
  retryable.value = false;
}

async function query(): Promise<void> {
  if (request.value || !startNodeId.value || !target.value.trim() || invalid.value) return;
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
    if (request.value !== controller || controller.signal.aborted) return;
    steps.value = result.steps;
    error.value = result.error;
    notice.value = result.notice ?? "";
    retryable.value = !!result.retryable;
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : "路径查询失败";
  } finally {
    if (request.value === controller && !controller.signal.aborted) request.value = null;
  }
}

function close(staticId?: string): void {
  request.value?.abort();
  closeDialog(dialog.value, () => {
    emit("close");
    if (staticId) locateStatic(staticId);
  });
}

watch([startNodeId, target], cancel, { flush: "sync" });
onMounted(() => showDialog(dialog.value));
onBeforeUnmount(() => {
  cancel();
  dialog.value?.close();
});
</script>

<template>
  <dialog ref="dialog" class="route-dialog ospf-path-dialog" aria-labelledby="ospfPathDialogTitle" @cancel.prevent="close()">
    <div class="route-dialog-shell">
      <header class="route-dialog-head">
        <div>
          <h2 id="ospfPathDialogTitle"><UiIcon name="routes" :size="20" />OSPF 路径查询</h2>
          <span>{{ names.get(startNodeId) ?? "未选择开始节点" }} · 按已生效的 OSPF 拓扑查询，草稿链路不参与</span>
        </div>
        <button class="icon-button" type="button" title="关闭" aria-label="关闭 OSPF 路径查询" @click="close()"><UiIcon name="close" :size="18" /></button>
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
            <input v-model="target" :aria-invalid="invalid" type="text" inputmode="url" placeholder="例如 198.18.0.3 或 2001:db8::1" autocomplete="off" required />
            <span class="field-hint">支持 IPv4 和 IPv6 地址</span>
          </label>
        </div>
        <button class="primary-button" type="submit" :disabled="!!request || invalid || !startNodeId || !target.trim()">
          {{ request ? "正在查询" : retryable ? "重试" : "查询路径" }}
        </button>
      </form>
      <div v-if="invalid" class="route-dialog-state error ospf-path-error" role="alert">请输入有效的 IPv4 或 IPv6 地址。</div>
      <div v-else-if="error" class="route-dialog-state error ospf-path-error" role="alert">{{ error }}</div>
      <div v-else-if="notice" class="route-dialog-state" role="status">{{ notice }}</div>
      <div v-else-if="request" class="route-dialog-state" role="status">
        <div class="route-loading-copy"><i aria-hidden="true"></i><span>正在查询经过的节点</span></div>
      </div>
      <div v-else-if="!steps.length" class="route-dialog-state">输入目标 IP 后查看路径拓扑</div>
      <div v-if="steps.length" class="ospf-path-topology" aria-label="OSPF 路径拓扑">
        <div class="ospf-path-viewport-tools" role="toolbar" aria-label="路径拓扑视口控制">
          <button class="icon-button" type="button" title="缩小" aria-label="缩小路径拓扑" @click="zoomTopology(-.1)"><UiIcon name="minus" :size="16" /></button>
          <span>{{ Math.round(topologyScale * 100) }}%</span>
          <button class="icon-button" type="button" title="放大" aria-label="放大路径拓扑" @click="zoomTopology(.1)"><UiIcon name="plus" :size="16" /></button>
          <button class="icon-button" type="button" title="重置视口" aria-label="重置路径拓扑视口" @click="centerTopologyView"><UiIcon name="fit" :size="16" /></button>
        </div>
        <div
          ref="topologyCanvas" class="ospf-path-viewport topology-surface" :class="{ zoomed: topologyScale > 1 }"
          :style="gridStyle" v-on="viewportEvents" tabindex="0" role="group" aria-label="路径拓扑画布"
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home 0 - ="
        >
          <div
            class="ospf-path-world topology-world" :style="worldStyle"
          >
            <svg :viewBox="`0 0 ${TOPOLOGY_WIDTH} ${TOPOLOGY_HEIGHT}`" role="img" aria-label="OSPF 路径拓扑">
              <line v-for="item in lines" :key="item.id" v-bind="item.line" class="ospf-path-link" :class="item.arrows.length ? 'active' : 'dim'" />
              <template v-for="item in lines" :key="item.id">
                <line v-if="item.arrows.length === 1" v-bind="item.line" class="wire-trace" :class="{ reverse: item.reverse }" />
                <polygon v-for="arrow in item.arrows" :key="arrow" :transform="arrow" points="9,0 -6,5 -6,-5" class="ospf-path-arrow" />
              </template>
            </svg>
            <div
              v-for="node in nodes" :key="node.id" class="ospf-path-node" :title="node.name"
              :class="activeNodes.has(node.id) ? 'active' : 'dim'"
              :style="{ left: `${topologyPosition(node.id).x}px`, top: `${topologyPosition(node.id).y}px` }"
            >
              <RouterGlyph />
              <strong>{{ node.name }}</strong><small>{{ node.routerId }}</small>
              <span v-if="stepNumbers.has(node.id)" class="router-endpoint">{{ stepNumbers.get(node.id) }}</span>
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
          <span v-else>{{ routeOutcome(step.route) }}</span>
          <div class="ospf-route-evidence">
            <small>Table {{ step.table }} · 本次检查 {{ checkTime(step.checkedAt) }} · 仅显示 BIRD 选路证据</small>
            <RouteOrigin :route="step.route" :node-id="step.nodeId" @open="close($event)" />
            <details>
              <summary>查看原始候选路由（{{ 1 + step.alternatives.length }}）</summary>
              <pre v-for="(entry, i) in [step.route, ...step.alternatives]" :key="i">{{ entry.prefix + ' ' + entry.summary + '\n' + entry.details }}</pre>
            </details>
          </div>
        </li>
      </ol>
    </div>
  </dialog>
</template>

<style scoped>
.ospf-route-evidence { grid-column: 1 / -1; min-width: 0; display: grid; gap: 5px; overflow-wrap: anywhere; }
.ospf-route-evidence summary { cursor: pointer; color: var(--accent); }
.ospf-route-evidence pre { max-height: 180px; white-space: pre-wrap; overflow: auto; }
</style>
