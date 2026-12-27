import { computed, ref, watch, type Ref } from "vue";
import { fitTopology, MIN_TOPOLOGY_SCALE, TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, worldPoint, zoomAt, type Point } from "./geometry";

export function useTopologyViewport(
  canvas: Readonly<Ref<HTMLElement | null>>,
  points: (compact: boolean) => Map<string, Point>,
  breakpoint = 700,
) {
  const scale = ref(1);
  const overview = computed(() => scale.value < 0.65);
  const minimum = ref(MIN_TOPOLOGY_SCALE);
  const pan = ref({ x: 0, y: 0 });
  const compact = ref(false);
  const projected = computed(() => points(compact.value));
  const position = (id: string) => projected.value.get(id) ?? { x: 0, y: 0 };
  // Keep the grid attached to the panned map. Using screen-space spacing
  // avoids a dense moiré pattern when fitting a large network.
  const gridStyle = computed(() => ({
    "--map-x": (pan.value.x % 100) + "px",
    "--map-y": (pan.value.y % 100) + "px",
  }));
  const worldStyle = computed(() => ({
    width: TOPOLOGY_WIDTH + "px", height: TOPOLOGY_HEIGHT + "px",
    // Preserve connector hit areas at common zoom levels. At extreme fit
    // scales, cap the compensation so neighboring cards stay selectable.
    "--topology-port-scale": Math.min(1.55, Math.max(1, 1 / scale.value)),
    transform: `translate(-50%, -50%) translate(${pan.value.x}px, ${pan.value.y}px) scale(${scale.value})`,
  }));
  let panning: { pointerId: number; x: number; y: number } | null = null;

  function center(): void {
    const el = canvas.value;
    if (!el?.clientWidth || !el.clientHeight) return;
    compact.value = el.clientWidth < breakpoint;
    const view = fitTopology([...projected.value.values()], el.clientWidth, el.clientHeight);
    minimum.value = Math.min(MIN_TOPOLOGY_SCALE, view.scale);
    scale.value = view.scale;
    pan.value = view.pan;
  }

  watch(canvas, (element, _, onCleanup) => {
    if (!element) return;
    const observer = new ResizeObserver(center);
    observer.observe(element);
    window.addEventListener("blur", cancelPan);
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("blur", cancelPan);
      cancelPan();
    });
    center();
  }, { flush: "post" });

  function zoom(delta: number, anchor = { x: 0, y: 0 }): void {
    const view = zoomAt(scale.value, pan.value, delta, anchor, minimum.value);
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

  function keydown(event: KeyboardEvent): void {
    if (event.target !== canvas.value || event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? 120 : 40;
    switch (event.key) {
      case "+": case "=": zoom(0.1); break;
      case "-": case "_": zoom(-0.1); break;
      case "0": case "Home": center(); break;
      case "ArrowLeft": pan.value.x += step; break;
      case "ArrowRight": pan.value.x -= step; break;
      case "ArrowUp": pan.value.y += step; break;
      case "ArrowDown": pan.value.y -= step; break;
      case "Escape": cancelPan(); break;
      default: return;
    }
    event.preventDefault();
  }

  function revealFocusedTarget(event: FocusEvent): void {
    const element = event.target;
    const surface = canvas.value;
    if (!surface || !(element instanceof HTMLElement) || !element.matches(":is([data-topology-node], [data-topology-link]):focus-visible")) return;
    const card = element.getBoundingClientRect();
    const bounds = surface.getBoundingClientRect();
    if (!overview.value && card.top >= bounds.top && card.left >= bounds.left
      && card.right <= bounds.right && card.bottom <= bounds.bottom - 52) return;
    const id = element.dataset.topologyNode;
    const point = id ? position(id) : pointAt(card.left + card.width / 2, card.top + card.height / 2);
    if (point) focusPoint(point);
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
    el.focus({ preventScroll: true });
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
    cancelPan();
  }

  function cancelPan(): void {
    if (!panning) return;
    const { pointerId } = panning;
    panning = null;
    if (canvas.value?.hasPointerCapture(pointerId)) canvas.value.releasePointerCapture(pointerId);
  }

  const viewportEvents = {
    wheel, keydown, focusin: revealFocusedTarget, pointerdown: startPan, pointermove: movePan, pointerup: stopPan,
    pointercancel: stopPan, lostpointercapture: stopPan,
  };
  return { scale, overview, minimum, position, center, zoom, compact, viewportEvents, pointAt, worldStyle, gridStyle, focusPoint };
}
