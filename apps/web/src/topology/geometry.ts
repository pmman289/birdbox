export interface Point { x: number; y: number }

export const TOPOLOGY_WIDTH = 2400;
export const TOPOLOGY_HEIGHT = 1600;
export const MIN_TOPOLOGY_SCALE = 0.25;
export const MAX_TOPOLOGY_SCALE = 1.8;
const centerX = TOPOLOGY_WIDTH / 2;
const centerY = TOPOLOGY_HEIGHT / 2;

export function fitTopology(points: Point[], width: number, height: number) {
  if (!points.length || !width || !height) return { scale: 1, pan: { x: 0, y: 0 } };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  // Reserve room for the controls. Fit can go below the manual zoom floor
  // for widely separated nodes. Node lookup still restores readable scale.
  const spanX = maxX - minX + 220, spanY = maxY - minY + 100;
  const fit = Math.min(1, (width - 16) / spanX, (height - 56) / spanY);
  // Start on an exact percentage so a zoom-in/out pair is reversible.
  const scale = Math.max(0.01, Math.floor(fit * 100) / 100);
  return {
    scale,
    pan: { x: (centerX - (minX + maxX) / 2) * scale, y: (centerY - (minY + maxY) / 2) * scale - 20 },
  };
}

/** Keep the world point under the pointer stationary while zooming. */
export function zoomAt(scale: number, pan: Point, delta: number, anchor: Point, minimum = MIN_TOPOLOGY_SCALE) {
  const next = Math.max(minimum, Math.min(MAX_TOPOLOGY_SCALE, Number((scale + delta).toFixed(2))));
  const ratio = next / scale;
  return {
    scale: next,
    pan: { x: anchor.x + (pan.x - anchor.x) * ratio, y: anchor.y + (pan.y - anchor.y) * ratio },
  };
}

export function worldPoint(point: Point, scale: number, pan: Point): Point {
  return { x: (point.x - pan.x) / scale + centerX, y: (point.y - pan.y) / scale + centerY };
}

/** Stop the drag preview at the card border instead of drawing across its label. */
export function cardBorder(start: Point, center: Point, halfWidth: number, halfHeight: number): Point {
  const dx = start.x - center.x, dy = start.y - center.y;
  const ratio = Math.max(Math.abs(dx) / halfWidth, Math.abs(dy) / halfHeight, 1);
  return { x: center.x + dx / ratio, y: center.y + dy / ratio };
}
