import { computed, ref, watch, type Ref } from "vue";
import { fitTopology, TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, worldPoint, zoomAt, type Point } from "./geometry";

export function useTopologyViewport(
  canvas: Readonly<Ref<HTMLElement | null>>,
  points: (compact: boolean) => Map<string, Point>,
  breakpoint = 700,
) {
  const scale = ref(1);
  const pan = ref({ x: 0, y: 0 });
  const compact = ref(false);
  const projected = computed(() => points(compact.value));
  const position = (id: string) => projected.value.get(id) ?? { x: 0, y: 0 };
  const worldStyle = computed(() => ({
    width: TOPOLOGY_WIDTH + "px", height: TOPOLOGY_HEIGHT + "px",
    transform: `translate(-50%, -50%) translate(${pan.value.x}px, ${pan.value.y}px) scale(${scale.value})`,
  }));
  let panning: { pointerId: number; x: number; y: number } | null = null;

  function center(): void {
    const el = canvas.value;
    if (!el?.clientWidth || !el.clientHeight) return;
    compact.value = el.clientWidth < breakpoint;
    const view = fitTopology([...projected.value.values()], el.clientWidth, el.clientHeight);
    scale.value = view.scale;
    pan.value = view.pan;
  }

  watch(canvas, (element, _, onCleanup) => {
    if (!element) return;
    const observer = new ResizeObserver(center);
    observer.observe(element);
    onCleanup(() => {
      observer.disconnect();
      panning = null;
    });
    center();
  }, { flush: "post" });

  function zoom(delta: number, anchor = { x: 0, y: 0 }): void {
    const view = zoomAt(scale.value, pan.value, delta, anchor);
    scale.value = view.scale;
    pan.value = view.pan;
  }

  function relativePoint(x: number, y: number): Point | null {
    const rect = canvas.value?.getBoundingClientRect();
    if (!rect) return null;
    return { x: x - rect.left - rect.width / 2, y: y - rect.top - rect.height / 2 };
  }

  function pointAt(x: number, y: number): Point | null {
    const point = relativePoint(x, y);
    return point && worldPoint(point, scale.value, pan.value);
  }

  function focusPoint(point: Point): void {
    scale.value = 1;
    pan.value = { x: TOPOLOGY_WIDTH / 2 - point.x, y: TOPOLOGY_HEIGHT / 2 - point.y - 20 };
  }

  function wheel(event: WheelEvent): void {
    // Plain scrolling must be able to leave a tall topology on a laptop or phone.
    if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    const anchor = relativePoint(event.clientX, event.clientY);
    if (!anchor) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? 0.1 : -0.1, anchor);
  }

  function startPan(event: PointerEvent): void {
    const el = canvas.value;
    if (!el || event.button !== 0 || !event.isPrimary || panning) return;
    if ((event.target as Element).closest("button, input, select, [data-edge], .topology-zoom")) return;
    event.preventDefault();
    panning = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    el.setPointerCapture(event.pointerId);
  }

  function movePan(event: PointerEvent): void {
    if (!panning || panning.pointerId !== event.pointerId) return;
    pan.value = { x: pan.value.x + event.clientX - panning.x, y: pan.value.y + event.clientY - panning.y };
    panning.x = event.clientX;
    panning.y = event.clientY;
  }

  function stopPan(event: PointerEvent): void {
    if (event.pointerId !== panning?.pointerId) return;
    panning = null;
    if (canvas.value?.hasPointerCapture(event.pointerId)) canvas.value.releasePointerCapture(event.pointerId);
  }

  const viewportEvents = {
    wheel, pointerdown: startPan, pointermove: movePan, pointerup: stopPan,
    pointercancel: stopPan, lostpointercapture: stopPan,
  };
  return { scale, position, center, zoom, compact, viewportEvents, pointAt, worldStyle, focusPoint };
}
