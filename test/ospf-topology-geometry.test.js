import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultTopologyPosition, fitTopology, groupParallelLinks, projectPosition, topologyLines,
  TOPOLOGY_HEIGHT, TOPOLOGY_WIDTH, unprojectPosition,
} from "../apps/web/src/ospf/topology-geometry.ts";

test("OSPF desktop and compact positions invert to the same saved layout after dragging", () => {
  const points = Array.from({ length: 4 }, (_, i) => defaultTopologyPosition(i, 4));
  const compact = points.map(point => projectPosition(point, true));
  assert.equal(new Set(compact.map(p => p.x)).size, 1);
  assert.equal(new Set(compact.map(p => p.y)).size, 4);
  for (const mobile of [false, true]) {
    for (const position of points) {
      const point = projectPosition(position, mobile);
      assert.deepEqual(unprojectPosition(point, mobile), position);
      const dragged = { x: point.x + 45, y: point.y + 35 };
      const saved = unprojectPosition(dragged, mobile);
      assert.deepEqual(projectPosition(saved, mobile), dragged);
      assert.notDeepEqual(saved, position);
    }
  }
});

test("OSPF fitting keeps small maps in view and centers off-axis layouts", () => {
  for (const [width, height] of [[720, 560], [292, 450]]) {
    const points = Array.from({ length: 4 }, (_, i) => {
      const point = defaultTopologyPosition(i, 4);
      return projectPosition({ x: point.x - 300, y: point.y + 110 }, width < 700);
    });
    const { scale, pan } = fitTopology(points, width, height);
    for (const point of points) {
      const x = (point.x - TOPOLOGY_WIDTH / 2) * scale + pan.x;
      const y = (point.y - TOPOLOGY_HEIGHT / 2) * scale + pan.y;
      assert.ok(Math.abs(x) + 90 * scale < width / 2);
      assert.ok(Math.abs(y) + 40 * scale < height / 2);
    }
  }
  assert.deepEqual(fitTopology([], 0, 0), { scale: 1, pan: { x: 0, y: 0 } });
});

test("OSPF parallel links occupy separate lines even when endpoints are reversed", () => {
  const positions = { a: { x: 10, y: 20 }, b: { x: 150, y: 20 }, c: { x: 150, y: 200 } };
  const links = [
    { from: "a", to: "b", id: "ab" }, { from: "b", to: "c", id: "bc" },
    { from: "b", to: "a", id: "ba" },
  ];
  const groups = groupParallelLinks(links);
  assert.equal(groups.size, 2);
  let lookups = 0;
  const lines = topologyLines(groups, id => { lookups += 1; return positions[id]; });
  assert.equal(lookups, 2 * links.length);
  assert.deepEqual(lines.get("ab"), { x1: 10, y1: 14, x2: 150, y2: 14 });
  assert.deepEqual(lines.get("ba"), { x1: 150, y1: 26, x2: 10, y2: 26 });
  assert.deepEqual(lines.get("bc"), { x1: 150, y1: 20, x2: 150, y2: 200 });
});
