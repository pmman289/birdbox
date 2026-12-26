import { TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH } from "../topology/geometry";
export { TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, MIN_TOPOLOGY_SCALE, fitTopology } from "../topology/geometry";

export interface OspfNodePosition {
  x: number;
  y: number;
  locked?: boolean;
}

const centerX = TOPOLOGY_WIDTH / 2;
const centerY = TOPOLOGY_HEIGHT / 2;

// On a phone a default row becomes a column. Use the same invertible mapping
// for saved positions, node cards, link endpoints and pointer coordinates.
const compactYScale = 0.5;
export function projectPosition(position: OspfNodePosition, compact: boolean): OspfNodePosition {
  if (!compact) return position;
  return {
    x: centerX + position.y - centerY,
    y: centerY + (position.x - centerX) * compactYScale,
  };
}

export function unprojectPosition(point: OspfNodePosition, compact: boolean): OspfNodePosition {
  if (!compact) return point;
  return {
    x: centerX + (point.y - centerY) / compactYScale,
    y: centerY + point.x - centerX,
  };
}

export function defaultTopologyPosition(index: number, total: number): OspfNodePosition {
  const columns = Math.min(6, Math.max(1, total));
  const rows = Math.max(1, Math.ceil(total / columns));
  const spacingX = 300, spacingY = 220;
  return {
    x: Math.max(100, centerX - (columns - 1) * spacingX / 2) + (index % columns) * spacingX,
    y: Math.max(80, centerY - (rows - 1) * spacingY / 2) + Math.floor(index / columns) * spacingY,
  };
}

export function nodePairKey(left: string, right: string): string {
  return left < right ? `${left}::${right}` : `${right}::${left}`;
}

type Edge = { from: string; to: string; id: string };

export function groupParallelLinks<Link extends Edge>(links: Link[]): Map<string, Link[]> {
  const groups = new Map<string, Link[]>();
  for (const link of links) {
    const key = nodePairKey(link.from, link.to);
    const group = groups.get(key);
    if (group) group.push(link);
    else groups.set(key, [link]);
  }
  return groups;
}

export function lineCoordinates(from: OspfNodePosition, to: OspfNodePosition, offset: number) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const ox = (-dy / length) * offset, oy = (dx / length) * offset;
  return { x1: from.x + ox, y1: from.y + oy, x2: to.x + ox, y2: to.y + oy };
}

/** Compute each line once. Reversed links share the same perpendicular axis. */
export function topologyLines(groups: Map<string, Edge[]>, position: (id: string) => OspfNodePosition) {
  const lines = new Map<string, ReturnType<typeof lineCoordinates>>();
  for (const group of groups.values()) {
    group.forEach((link, index) => {
      const sign = link.from < link.to ? 1 : -1;
      const offset = sign * (index - (group.length - 1) / 2) * 12;
      lines.set(link.id, lineCoordinates(position(link.from), position(link.to), offset));
    });
  }
  return lines;
}
