import { computed, ref, watch, type Ref } from "vue";

import type { IbgpDomain, ManagedNode, TopologyPosition } from "@birdbox/contracts/inventory";

interface Drag {
  nodeId: string;
  pointerId: number;
  startX: number;
  startY: number;
  origin: TopologyPosition;
  position: TopologyPosition | null;
}

export function defaultLayoutFor(index: number): TopologyPosition {
  return { x: 36 + (index % 4) * 190, y: 40 + Math.floor(index / 4) * 140, locked: false };
}

// Turn a four-node row into a column on a phone. The inverse maps the
// dragged card back to the same stored coordinates used by a wide canvas.
const rowScale = 0.55;
const columnScale = 1.15;

export function projectIbgpPosition(position: TopologyPosition, compact: boolean): TopologyPosition {
  if (!compact) return position;
  return { x: position.y * columnScale, y: position.x * rowScale, locked: position.locked };
}

export function savedIbgpPosition(position: TopologyPosition, compact: boolean): TopologyPosition {
  const x = compact ? position.y / rowScale : position.x;
  const y = compact ? position.x / columnScale : position.y;
  return { x: Math.round(x), y: Math.round(y), locked: position.locked };
}

export function useIbgpCanvas(
  canvas: Readonly<Ref<HTMLElement | null>>,
  draft: Ref<IbgpDomain | null>,
  nodes: Readonly<Ref<ManagedNode[]>>,
  blocked: () => boolean,
  save: (nodeId: string) => void,
) {
  const width = ref(0);
  const compact = computed(() => (width.value || window.innerWidth) < 620);
  const dragging = ref<Drag | null>(null);
  let ignoreClick: string | null = null;

  watch(canvas, (element, _, onCleanup) => {
    if (!element) return;
    const measure = () => { if (element.clientWidth) width.value = element.clientWidth; };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  }, { flush: "post" });
  watch([draft, compact], () => { dragging.value = null; });

  const canvasNodes = computed(() => {
    const domain = draft.value;
    if (!domain) return [];
    const members = new Map(domain.members.map(member => [member.nodeId, member.address]));
    const counts = new Map<string, number>();
    for (const { leftNodeId, rightNodeId } of domain.adjacencies) {
      counts.set(leftNodeId, (counts.get(leftNodeId) ?? 0) + 1);
      counts.set(rightNodeId, (counts.get(rightNodeId) ?? 0) + 1);
    }
    return nodes.value.flatMap(({ id, name }) => members.has(id)
      ? [{ id, name, address: members.get(id), connectionCount: counts.get(id) ?? 0 }]
      : []);
  });
  const positions = computed(() => {
    const layout = draft.value?.layout ?? {};
    const drag = dragging.value;
    return new Map(canvasNodes.value.map((node, index) => {
      const saved = Object.hasOwn(layout, node.id) ? layout[node.id]! : defaultLayoutFor(index);
      const position = drag?.nodeId === node.id && drag.position ? drag.position : projectIbgpPosition(saved, compact.value);
      return [node.id, position];
    }));
  });
  function layoutForId(nodeId: string): TopologyPosition {
    return positions.value.get(nodeId) ?? defaultLayoutFor(0);
  }

  function startDrag(event: PointerEvent, nodeId: string): void {
    if (!event.isPrimary || event.button !== 0 || dragging.value) return;
    ignoreClick = null;
    const element = canvas.value;
    const origin = layoutForId(nodeId);
    if (!element || !draft.value || blocked() || origin.locked) return;
    dragging.value = {
      nodeId, pointerId: event.pointerId, origin, position: null,
      startX: event.clientX + element.scrollLeft, startY: event.clientY + element.scrollTop,
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function dragNode(event: PointerEvent): void {
    const drag = dragging.value;
    const element = canvas.value;
    if (!drag || !element || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX + element.scrollLeft - drag.startX;
    const dy = event.clientY + element.scrollTop - drag.startY;
    if (!drag.position && Math.hypot(dx, dy) < 4) return;
    drag.position = { x: Math.max(8, drag.origin.x + dx), y: Math.max(8, drag.origin.y + dy), locked: false };
  }

  function stopDrag(event: PointerEvent): void {
    const drag = dragging.value;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragging.value = null;
    if (!drag.position || event.type !== "pointerup" || !draft.value || blocked()) return;
    ignoreClick = drag.nodeId;
    const next = savedIbgpPosition(drag.position, compact.value);
    const old = savedIbgpPosition(drag.origin, compact.value);
    if (next.x === old.x && next.y === old.y) return;
    draft.value.layout[drag.nodeId] = next;
    save(drag.nodeId);
  }

  function shouldSelect(event: MouseEvent, nodeId: string): boolean {
    const ignored = event.detail > 0 && ignoreClick === nodeId;
    ignoreClick = null;
    return !ignored;
  }

  return { canvasNodes, layoutForId, startDrag, dragNode, stopDrag, shouldSelect };
}
