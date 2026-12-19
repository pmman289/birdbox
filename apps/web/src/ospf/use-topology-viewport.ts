import { computed, ref, watch, type Ref } from "vue";
import {
  fitTopology, projectPosition, unprojectPosition, MIN_TOPOLOGY_SCALE, TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH,
  type OspfNodePosition,
} from "./topology-geometry";

export function useTopologyViewport(
  topologyCanvas: Readonly<Ref<HTMLElement | null>>,
  positions: Readonly<Ref<Record<string, OspfNodePosition>>>,
) {
  const topologyScale = ref(1);
  const topologyPan = ref({ x: 0, y: 0 });
  const compact = ref(false);
  const projected = computed(() => new Map(Object.entries(positions.value)
    .map(([id, point]) => [id, projectPosition(point, compact.value)])));
  const topologyPosition = (id: string) => projected.value.get(id) ?? { x: 0, y: 0 };
  let panning: { pointerId: number; x: number; y: number } | null = null;

  function centerTopologyView(): void {
    const canvas = topologyCanvas.value;
    if (!canvas?.clientWidth || !canvas.clientHeight) return;
    compact.value = canvas.clientWidth < 700;
    const { scale, pan } = fitTopology([...projected.value.values()], canvas.clientWidth, canvas.clientHeight);
    topologyScale.value = scale;
    topologyPan.value = pan;
  }

  watch(topologyCanvas, (canvas, _old, onCleanup) => {
    if (!canvas) return;
    const observer = new ResizeObserver(centerTopologyView);
    observer.observe(canvas);
    onCleanup(() => observer.disconnect());
    centerTopologyView();
  }, { flush: "post" });

  function zoomTopology(delta: number, anchorX = 0, anchorY = 0): void {
    const next = Math.max(MIN_TOPOLOGY_SCALE, Math.min(1.8, Number((topologyScale.value + delta).toFixed(2))));
    const ratio = next / topologyScale.value;
    topologyPan.value = {
      x: anchorX + (topologyPan.value.x - anchorX) * ratio,
      y: anchorY + (topologyPan.value.y - anchorY) * ratio,
    };
    topologyScale.value = next;
  }

  function handleTopologyWheel(event: WheelEvent): void {
    const rect = topologyCanvas.value?.getBoundingClientRect();
    if (!rect || !event.deltaY) return;
    zoomTopology(event.deltaY < 0 ? 0.1 : -0.1,
      event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
  }

  function topologyCanvasPoint(clientX: number, clientY: number): OspfNodePosition | null {
    const rect = topologyCanvas.value?.getBoundingClientRect();
    if (!rect) return null;
    return unprojectPosition({
      x: (clientX - rect.left - rect.width / 2 - topologyPan.value.x) / topologyScale.value + TOPOLOGY_WIDTH / 2,
      y: (clientY - rect.top - rect.height / 2 - topologyPan.value.y) / topologyScale.value + TOPOLOGY_HEIGHT / 2,
    }, compact.value);
  }

  function startTopologyPan(event: PointerEvent): void {
    const canvas = topologyCanvas.value;
    if (!canvas || event.button !== 0 || !event.isPrimary || panning) return;
    if ((event.target as Element).closest("button, input, select, .ospf-link-hit, .ospf-link-label, .ospf-topology-zoom")) return;
    // Repeated drags over SVG text can start a native selection drag and
    // cancel pointer capture halfway through panning.
    event.preventDefault();
    panning = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  }

  function moveTopologyPan(event: PointerEvent): void {
    if (!panning || panning.pointerId !== event.pointerId) return;
    topologyPan.value = {
      x: topologyPan.value.x + event.clientX - panning.x,
      y: topologyPan.value.y + event.clientY - panning.y,
    };
    panning.x = event.clientX;
    panning.y = event.clientY;
  }

  function stopTopologyPan(event: PointerEvent): void {
    if (!panning || event.pointerId !== panning.pointerId) return;
    panning = null;
    const canvas = topologyCanvas.value;
    if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  }

  return {
    topologyScale, topologyPan, topologyPosition, topologyCanvasPoint,
    centerTopologyView, zoomTopology, handleTopologyWheel, startTopologyPan, moveTopologyPan, stopTopologyPan,
  };
}
