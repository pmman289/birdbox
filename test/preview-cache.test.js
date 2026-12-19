import test from "node:test";
import assert from "node:assert/strict";
import { PreviewCache, topologyHash } from "../src/preview-cache.js";

test("only successful previews reserve cache slots, and expiry runs even on an idle service", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const cache = new PreviewCache(2);
  const snapshot = { resource: { name: "first" }, revision: 1, hash: "a" };
  const first = cache.issue(snapshot);
  snapshot.resource.name = "second";
  t.mock.timers.tick(100);
  const second = cache.issue(snapshot);
  assert.equal(cache.get(cache.issue(null)), undefined);
  assert.equal(cache.get(first).resource.name, "first");
  assert.equal(cache.get(second).resource.name, "second");
  assert.equal(cache.get([second]), undefined);
  const third = cache.issue(snapshot);
  assert.equal(cache.get(first), undefined);
  assert.equal(cache.get(third).hash, "a");
  t.mock.timers.tick(299_999);
  assert.ok(cache.get(second));
  t.mock.timers.tick(1);
  assert.equal(cache.get(second), undefined);
  const fresh = cache.issue(snapshot);
  t.mock.timers.tick(300_000);
  assert.equal(cache.get(fresh), undefined);
});

test("a topology review ignores layout and object key order but binds ordered policy steps", () => {
  const value = { layout: { a: { x: 0, y: 1 } }, node: { id: "a", policy: ["one", "two"] } };
  const reordered = { node: { policy: ["one", "two"], id: "a" }, layout: {} };
  assert.equal(topologyHash(value), topologyHash(reordered));
  reordered.node.policy.reverse();
  assert.notEqual(topologyHash(value), topologyHash(reordered));
});
