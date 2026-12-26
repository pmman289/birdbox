import test from "node:test";
import assert from "node:assert/strict";
import { PreviewCache, topologyHash } from "../src/preview-cache.js";
import { ResourceReviews } from "../src/resource-review.js";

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

test("a cache read cannot mutate the reviewed object or extend its lease when wall time moves backwards", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const cache = new PreviewCache(2);
  const key = cache.issue({ resource: { name: "fixed" }, revision: 1, hash: "x" });
  cache.get(key).resource.name = "changed";
  assert.equal(cache.get(key).resource.name, "fixed");
  t.mock.timers.setTime(10);
  elapsed = 300_001;
  assert.equal(cache.active(key), false);
  assert.equal(cache.get(key), undefined);
});

test("a credential-free receipt survives ticket retirement but expires on the original timeline", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const reviews = new ResourceReviews({ label: "test", staleCode: "TEST_PREVIEW_STALE", capacity: 1 });
  const ticket = reviews.issue(true, "first", 1, "a", { secret: "temporary" }, "one");
  const request = { ...ticket, id: "first", mode: "apply" };
  const accepted = reviews.open(request, 1);
  t.mock.timers.tick(290_000);
  accepted.complete();
  assert.throws(() => reviews.open(request, 1), { code: "TEST_PREVIEW_STALE" });
  assert.deepEqual(reviews.comparison(ticket.previewId, 2, (id, hash) => id === "one" && hash === "a"), { matchesPreview: true });
  assert.deepEqual(reviews.comparison(ticket.previewId, 1, () => true), { matchesPreview: false });
  assert.deepEqual(reviews.comparison(ticket.previewId, 2, () => true, () => false), { matchesPreview: null });
  t.mock.timers.tick(10_000);
  assert.deepEqual(reviews.comparison(ticket.previewId, 2, () => true), { matchesPreview: null });
});
