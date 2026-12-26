import { computed, ref, watch, type Ref } from "vue";

import { useTopologyViewport } from "../topology/use-topology-viewport";
import type { IbgpDomain, ManagedNode, TopologyPosition } from "@birdbox/contracts/inventory";

interface Drag {
  nodeId: string;
  pointerId: number;
  target: HTMLElement;
  startX: number;
  startY: number;
  origin: TopologyPosition;
  position: TopologyPosition | null;
}

export function defaultLayoutFor(index: number, total = 4): TopologyPosition {
  const spacing = total < 4 ? 270 : 190;
  return { x: 36 + (index % 4) * spacing, y: 40 + Math.floor(index / 4) * 140, locked: false };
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
  const dragging = ref<Drag | null>(null);
  let ignoreClick: string | null = null;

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
  // Stored iBGP coordinates are card corners. The shared viewport and lines
  // operate on centers, keeping the storage format independent of zoom.
  const viewport = useTopologyViewport(canvas, compact => {
    const layout = draft.value?.layout ?? {};
    const drag = dragging.value;
    return new Map(canvasNodes.value.map((node, index) => {
      const saved = Object.hasOwn(layout, node.id) ? layout[node.id]! : defaultLayoutFor(index, canvasNodes.value.length);
      const pos = drag?.nodeId === node.id && drag.position ? drag.position : projectIbgpPosition(saved, compact);
      return [node.id, { x: pos.x + 72, y: pos.y + 34 }];
    }));
  }, 620);
  const { compact, scale, position } = viewport;
  function cancelDrag(): void {
    const drag = dragging.value;
    if (!drag) return;
    dragging.value = null;
    if (drag.position) ignoreClick = drag.nodeId;
    if (drag.target.hasPointerCapture(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
  }
  function cancelOnEscape(event: KeyboardEvent) {
    if (event.key === "Escape") cancelDrag();
  }
  watch([draft, compact, blocked], cancelDrag);
  watch(canvas, (element, _, onCleanup) => {
    if (!element) return;
    window.addEventListener("blur", cancelDrag);
    window.addEventListener("keydown", cancelOnEscape);
    onCleanup(() => {
      window.removeEventListener("blur", cancelDrag);
      window.removeEventListener("keydown", cancelOnEscape);
      cancelDrag();
    });
  });
  watch(draft, () => viewport.center(), { flush: "post" });

  function layoutForId(id: string): TopologyPosition {
    const p = position(id);
    return { x: p.x - 72, y: p.y - 34, locked: draft.value?.layout[id]?.locked ?? false };
  }

  function startDrag(event: PointerEvent, nodeId: string): void {
    if (!event.isPrimary || event.button !== 0 || dragging.value) return;
    ignoreClick = null;
    const element = canvas.value;
    const origin = layoutForId(nodeId);
    if (!element || !draft.value || blocked() || origin.locked) return;
    dragging.value = {
      nodeId, target: event.currentTarget as HTMLElement, pointerId: event.pointerId, origin, position: null,
      startX: event.clientX, startY: event.clientY,
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function dragNode(event: PointerEvent): void {
    const drag = dragging.value;
    const element = canvas.value;
    if (!drag || !element || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.position && Math.hypot(dx, dy) < 4) return;
    // The camera centers the map, so a visible card may cross the world origin.
    // Keep the same signed coordinates for the card, its edges and storage.
    drag.position = { x: drag.origin.x + dx / scale.value, y: drag.origin.y + dy / scale.value, locked: false };
  }

  function stopDrag(event: PointerEvent): void {
    const drag = dragging.value;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragging.value = null;
    if (!drag.position) return;
    // Some touch devices send a compatibility click after cancelling a drag.
    // Suppress it so the editor cannot steal focus and scroll the map away.
    ignoreClick = drag.nodeId;
    if (event.type !== "pointerup" || !draft.value || blocked()) return;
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

  return { ...viewport, canvasNodes, layoutForId, startDrag, dragNode, stopDrag, shouldSelect, dragging };
}
