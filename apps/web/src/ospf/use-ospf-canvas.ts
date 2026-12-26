import { computed, ref, shallowRef, watch, type Ref } from "vue";

import { api } from "../shared/api-client";
import { dispatchToast } from "../shared/events";
import { useDragCancellation } from "../topology/use-drag-cancellation";
import { useTopologyViewport } from "../topology/use-topology-viewport";
import type { DomainSnapshot } from "./domain-draft";
import { useOspfLayoutQueue, type NodeLayout } from "./use-ospf-layout-queue";
import {
  defaultTopologyPosition, projectPosition, unprojectPosition,
  TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, type OspfNodePosition,
} from "./topology-geometry";

interface Card { id: string }

export function useOspfCanvas(
  topologyCanvas: Readonly<Ref<HTMLElement | null>>,
  nodes: Readonly<Ref<readonly Card[]>>,
  blocked: () => boolean,
  domain: () => string | null,
) {
  const managedIds = computed(() => new Set(nodes.value.map(node => node.id)));
  const queue = useOspfLayoutQueue({
    available: () => managedIds.value,
    domain,
    write: layout => api("/api/ospf/layout", {
      method: "PATCH", mutationWait: false, body: JSON.stringify({ layout }),
    }),
    report: reason => dispatchToast("OSPF 拓扑位置保存失败。" + reason, "error"),
  });
  const nodePosition = shallowRef<NodeLayout>({});

  const dragging = ref<{ id: string; dx: number; dy: number; start: OspfNodePosition; moved: boolean; pointerId: number; target: HTMLElement } | null>(null);
  const suppressNodeClickId = ref<string | null>(null);

  const {
    scale: topologyScale, position: topologyPosition, center: centerTopologyView,
    compact: compactMap, overview, zoom: zoomTopology, pointAt, viewportEvents, minimum: minimumScale, worldStyle, gridStyle, focusPoint,
  } = useTopologyViewport(topologyCanvas, compact => new Map(Object.entries(nodePosition.value)
    .map(([id, point]) => [id, projectPosition(point, compact)])));
  function topologyCanvasPoint(x: number, y: number) {
    const point = pointAt(x, y);
    return point && unprojectPosition(point, compactMap.value);
  }

  function ensureNodePositions(nextNodes: readonly Card[] = nodes.value): void {
    const validIds = new Set(nextNodes.map((node) => node.id));
    const next = Object.fromEntries(
      Object.entries(nodePosition.value).filter(([id]) => validIds.has(id)),
    ) as Record<string, OspfNodePosition>;
    // During bootstrap the inventory and OSPF domain load independently. Keep
    // the server layout until node IDs are available, then prune stale entries.
    if (!nextNodes.length) return;
    nextNodes.forEach((node, index) => {
      if (next[node.id]) return;
      next[node.id] = defaultTopologyPosition(index, nextNodes.length);
    });
    nodePosition.value = next;
    centerTopologyView();
  }
  function resetTopologyLayout(): void {
    if (blocked()) return;
    if (!window.confirm("重新排列并保存所有节点的位置？这将覆盖原有布局。若只想看全节点，请使用画布上的适应视图按钮。")) return;
    const next: Record<string, OspfNodePosition> = {};
    nodes.value.forEach((node, index) => {
      next[node.id] = defaultTopologyPosition(index, nodes.value.length);
    });
    nodePosition.value = next;
    centerTopologyView();
    queue.schedule(next);
  }

  function startNodeDrag(event: PointerEvent, node: Card): void {
    suppressNodeClickId.value = null;
    if (blocked() || event.button !== 0 || !event.isPrimary || dragging.value) return;
    const target = event.currentTarget as HTMLElement;
    event.preventDefault();
    const pointAtPointer = topologyCanvasPoint(event.clientX, event.clientY);
    if (!pointAtPointer) return;
    const point = nodePosition.value[node.id];
    if (!point || point.locked) return;
    dragging.value = {
      id: node.id,
      start: point,
      dx: pointAtPointer.x - point.x,
      dy: pointAtPointer.y - point.y,
      moved: false,
      pointerId: event.pointerId,
      target,
    };
    target.setPointerCapture(event.pointerId);
  }
  function dragNode(event: PointerEvent): void {
    const drag = dragging.value;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const point = topologyCanvasPoint(event.clientX, event.clientY);
    if (!point) return;
    const x = Math.max(70, Math.min(TOPOLOGY_WIDTH - 70, point.x - drag.dx));
    const y = Math.max(45, Math.min(TOPOLOGY_HEIGHT - 45, point.y - drag.dy));
    if (!drag.moved && Math.hypot(x - drag.start.x, y - drag.start.y) < 3) return;
    drag.moved = true;
    nodePosition.value = { ...nodePosition.value, [drag.id]: { ...drag.start, x, y } };
  }
  function cancelNodeDrag(): void {
    const drag = dragging.value;
    dragging.value = null;
    if (!drag) return;
    if (drag.moved) {
      suppressNodeClickId.value = drag.id;
      nodePosition.value = { ...nodePosition.value, [drag.id]: drag.start };
    }
    if (drag.target.hasPointerCapture(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
  }
  function stopNodeDrag(event: PointerEvent): void {
    const drag = dragging.value;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (event.type !== "pointerup") return cancelNodeDrag();
    dragging.value = null;
    if (!drag.moved) return;
    suppressNodeClickId.value = drag.id;
    // Save only the moved card. A click, cancelled drag or wire gesture never patches layout.
    const snapshot = { [drag.id]: { ...nodePosition.value[drag.id]! } };
    queue.schedule(snapshot);
  }

  function shouldSelect(event: MouseEvent, id: string): boolean {
    const ignored = event.detail > 0 && suppressNodeClickId.value === id;
    suppressNodeClickId.value = null;
    return !ignored;
  }

  function hydrateLayout(snapshot: DomainSnapshot) {
    queue.hydrate(snapshot.layout, new Set(snapshot.domains.map(item => item.id)), snapshot.managedIds);
  }

  watch(managedIds, (ids, previous) => {
    const gone = [...previous].filter(id => !ids.has(id));
    if (!gone.length) return;
    if (dragging.value && !ids.has(dragging.value.id)) cancelNodeDrag();
    queue.forget(gone);
    const next = { ...nodePosition.value };
    for (const id of gone) delete next[id];
    nodePosition.value = next;
  }, { flush: "sync" });
  useDragCancellation(() => !!dragging.value, cancelNodeDrag);
  watch([blocked, compactMap], cancelNodeDrag, { flush: "sync" });

  return {
    topologyScale, topologyPosition, centerTopologyView, zoomTopology, viewportEvents, minimumScale, worldStyle, gridStyle, overview, focusPoint,
    dragging, startNodeDrag, dragNode, stopNodeDrag, shouldSelect, ensureNodePositions, resetTopologyLayout, nodePosition,
    hydrateLayout, restoreLayout: queue.restore, layoutSaving: queue.pending, layoutSaveError: queue.error,
    retryLayoutSave: queue.retry, flushLayout: queue.flush,
  };
}
