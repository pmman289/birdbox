import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { useConnectionSelection } from "../apps/web/src/topology/use-connection-selection.ts";
import { cardBorder, fitTopology, worldPoint, zoomAt } from "../apps/web/src/topology/geometry.ts";
import { projectIbgpPosition, savedIbgpPosition } from "../apps/web/src/ibgp/use-ibgp-canvas.ts";

function fixture(t) {
  const nodes = ref(["a", "b", "c"].map(id => ({ id, name: id.toUpperCase() })));
  const pairs = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const connection = scope.run(() => useConnectionSelection(() => nodes.value, (...pair) => pairs.push(pair)));
  return { nodes, connection, pairs };
}

test("click and drag share endpoint validation and only complete a distinct pair", t => {
  const { connection, pairs } = fixture(t);
  connection.connect("a", "a");
  connection.connect("bad", "c");
  connection.port("a");
  connection.choose("a");
  connection.choose("bad");
  assert.equal(connection.step.value, "b");
  assert.deepEqual(pairs, []);
  connection.choose("b");
  assert.equal(connection.step.value, "config");
  assert.deepEqual(pairs, [["a", "b"]]);
  connection.change("b");
  assert.equal(connection.from.value.name, "A");
  assert.equal(connection.to.value, undefined);
  connection.choose("c");
  connection.clear();
  connection.connect("c", "b");
  assert.deepEqual(pairs, [["a", "b"], ["a", "c"], ["c", "b"]]);
});

test("cancel, removing an endpoint or running out of nodes abandons an incomplete connection", async t => {
  const { nodes, connection, pairs } = fixture(t);
  connection.port("a");
  connection.port("a");
  assert.equal(connection.step.value, "idle");
  connection.start();
  connection.choose("a");
  nodes.value.shift();
  await nextTick();
  assert.equal(connection.step.value, "idle");
  connection.start();
  assert.equal(connection.step.value, "a");
  nodes.value.pop();
  await nextTick();
  connection.start();
  assert.equal(connection.step.value, "idle");
  assert.deepEqual(pairs, []);
});

test("zoom preserves the point under the pointer and fits negative coordinates without changing layout", () => {
  const points = [{ x: -300, y: -80 }, { x: 450, y: 340 }];
  const original = structuredClone(points);
  const { scale, pan } = fitTopology(points, 630, 420);
  const anchor = { x: -140, y: 50 };
  const before = worldPoint(anchor, scale, pan);
  const next = zoomAt(scale, pan, 0.1, anchor);
  const after = worldPoint(anchor, next.scale, next.pan);
  assert.ok(Math.hypot(after.x - before.x, after.y - before.y) < 1e-8);
  assert.equal(zoomAt(next.scale, next.pan, -0.1, anchor).scale, scale);
  assert.equal(zoomAt(scale, pan, 10, anchor).scale, 1.8);
  assert.equal(zoomAt(scale, pan, -10, anchor).scale, 0.25);
  assert.deepEqual(points, original);
  const saved = { ...points[0], locked: false };
  assert.deepEqual(savedIbgpPosition(projectIbgpPosition(saved, true), true), saved);
});

test("a wire arriving from either side or above stops at the target card border", () => {
  const center = { x: 100, y: 200 };
  assert.deepEqual(cardBorder({ x: -100, y: 200 }, center, 72, 34), { x: 28, y: 200 });
  assert.deepEqual(cardBorder({ x: 300, y: 200 }, center, 72, 34), { x: 172, y: 200 });
  assert.deepEqual(cardBorder({ x: 100, y: 30 }, center, 72, 34), { x: 100, y: 166 });
  assert.deepEqual(cardBorder(center, center, 72, 34), center);
});

test("fit includes widely spaced nodes even when the map needs less than 25% magnification", () => {
  const points = [{ x: -1300, y: 0 }, { x: 2600, y: 1400 }];
  const { scale, pan } = fitTopology(points, 310, 320);
  assert.ok(scale > 0 && scale < 0.25);
  for (const point of points) {
    assert.ok(Math.abs((point.x - 1200) * scale + pan.x) + 90 * scale < 155);
    assert.ok(Math.abs((point.y - 800) * scale + pan.y) + 40 * scale < 160);
  }
  assert.equal(zoomAt(scale, pan, -0.1, { x: 0, y: 0 }, scale).scale, scale);
});
