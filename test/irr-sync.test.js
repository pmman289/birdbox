import test from "node:test";
import assert from "node:assert/strict";
import { setupResourceApi } from "./helpers/resource-api.js";
import { normalizeDefine } from "../src/bird-policy-resources.js";
import { createIrrSync } from "../src/irr-sync.js";
import { startIrrScheduler } from "../src/irr-scheduler.js";

async function fixture(t) {
  const h = await setupResourceApi(t);
  await h.store.mutate(draft => draft.defines.push(normalizeDefine({
    id: "dynamic", name: "DYNAMIC", label: "IRR", type: "cidr4", nodeIds: ["one"], entries: ["198.51.100.0/24"],
    entrySource: { kind: "irr-as-set", asSet: "AS-EXAMPLE", server: "rr.example", databases: [], refreshIntervalSeconds: 3600, prefixLimit: 100 },
    sync: { status: "ready", lastAttemptAt: null, lastSuccessAt: "2026-01-01T00:00:00.000Z", nextRefreshAt: null, error: null, contentHash: "old" },
  })));
  const lookup = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const resolver = t.mock.fn(() => { entered.resolve(); return lookup.promise; });
  const events = [];
  const { syncIrrDefine: sync, syncScheduledIrrDefine: scheduled } = createIrrSync({
    ...h, getEvents: () => events, addEvent: (level, message) => events.push({ level, message }),
  }, resolver);
  return { ...h, sync, scheduled, lookup, entered, resolver, events };
}

const expanded = { entries: ["203.0.113.0/24"], contentHash: "new" };

test("scheduled and manual IRR sync share one resolution and deploy only once", async t => {
  const h = await fixture(t);
  const revision = h.store.revisionOf(await h.store.read());
  const scheduled = h.scheduled("dynamic", Date.now(), new AbortController().signal);
  await h.entered.promise;
  const manual = h.sync("dynamic", { inventoryRevision: revision });
  const duplicate = h.sync("dynamic");
  await h.lock(() => true);
  await assert.rejects(h.sync("dynamic", { inventoryRevision: revision - 1 }), { code: "STATE_CONFLICT" });
  h.lookup.resolve(expanded);
  const [a, b] = await Promise.all([manual, duplicate, scheduled]);
  assert.equal(h.resolver.mock.callCount(), 1);
  assert.equal(a.payload.inventoryRevision, revision + 1);
  assert.deepEqual(a, b);
  assert.equal(a.payload.changed, true);
  assert.deepEqual(a.payload.resource.entries, expanded.entries);
  assert.deepEqual(h.calls.map(call => call.method), ["bird.stage", "bird.apply"]);
});

for (const failed of [false, true]) {
  test(`stale IRR ${failed ? "failure" : "success"} cannot overwrite a newer snapshot or increment its revision`, async t => {
    const h = await fixture(t);
    const work = h.sync("dynamic");
    await h.entered.promise;
    await h.store.mutate(draft => {
      draft.defines[0].entries = ["192.0.2.0/24"];
      draft.defines[0].sync.contentHash = "winning";
    });
    const saved = await h.store.read();
    await assert.rejects(h.sync("dynamic"), { code: "TASK_BUSY" });
    if (failed) h.lookup.reject(new Error("bgpq4 unavailable"));
    else h.lookup.resolve(expanded);
    await assert.rejects(work, failed ? /bgpq4 unavailable/ : { code: "STATE_CONFLICT" });
    const current = await h.store.read();
    assert.equal(h.store.revisionOf(current), h.store.revisionOf(saved));
    assert.deepEqual(current, saved);
    assert.deepEqual(h.calls, []);
  });
}

test("IRR refresh repairs stale metadata without reloading an unchanged bundle", async t => {
  const h = await fixture(t);
  h.lookup.resolve({ entries: ["198.51.100.0/24"], contentHash: "corrected" });
  const { payload } = await h.sync("dynamic");
  assert.equal(payload.changed, false);
  assert.equal(payload.resource.sync.contentHash, "corrected");
  assert.deepEqual(h.calls, []);
});

test("a committed IRR sync with journal cleanup pending does not write a false failure", async t => {
  const h = await fixture(t);
  h.lookup.resolve(expanded);
  t.mock.method(h.deploymentService, "clearJournal", async () => { throw new Error("temporarily unavailable"); });
  await assert.rejects(h.sync("dynamic"), { code: "DEPLOYMENT_CLEANUP_PENDING" });
  const resource = (await h.store.read()).defines[0];
  assert.equal(resource.sync.status, "ready");
  assert.deepEqual(resource.entries, expanded.entries);
  assert.deepEqual(h.events, []);
});

test("a later entry in a scheduled IRR scan is checked again after a manual refresh or disable", async t => {
  const h = await fixture(t);
  const original = await h.store.read();
  const define = original.defines[0];
  const queued = [{ ...define, id: "first" }, define];
  for (const update of [
    item => { item.sync.nextRefreshAt = new Date(Date.now() + 3_600_000).toISOString(); },
    item => { item.enabled = false; item.sync.nextRefreshAt = null; },
  ]) {
    const scanned = [];
    const scheduler = startIrrScheduler({
      intervalMs: 60_000, available: () => true,
      read: async () => ({ ...original, defines: queued }),
      async sync(id, now, signal) {
        scanned.push(id);
        if (id === "first") await h.store.mutate(draft => update(draft.defines[0]));
        else await h.scheduled(id, now, signal);
      },
    });
    try {
      await scheduler.run();
      assert.deepEqual(scanned, ["first", "dynamic"]);
      assert.equal(h.resolver.mock.callCount(), 0);
      assert.deepEqual(h.calls, []);
    } finally {
      await scheduler.stop();
    }
  }
});

test("a stopped IRR schedule aborts an in-flight lookup without recording an error, staging or bumping the revision", async t => {
  const h = await fixture(t);
  const before = h.store.revisionOf(await h.store.read());
  const scheduler = startIrrScheduler({
    intervalMs: 60_000, available: () => true,
    read: () => h.store.read(), sync: h.scheduled,
  });
  t.after(() => scheduler.stop());
  await h.entered.promise;
  const signal = h.resolver.mock.calls[0].arguments[2];
  assert.equal(signal.aborted, false);
  const drained = scheduler.stop();
  assert.equal(signal.aborted, true);
  h.lookup.resolve(expanded);
  await drained;
  await scheduler.run();
  assert.equal(h.resolver.mock.callCount(), 1);
  assert.equal(h.store.revisionOf(await h.store.read()), before);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.events, []);
});

test("IRR scans skip recovery, coalesce ticks, and stop before the next Define when deployment begins", async t => {
  const h = await fixture(t);
  const inventory = await h.store.read();
  const template = inventory.defines[0];
  let available = false;
  const read = t.mock.fn(async () => ({ ...inventory, defines: [
    { ...template, id: "disabled", enabled: false },
    { ...template, id: "future", sync: { nextRefreshAt: "2999-12-01T00:00:00.000Z" } },
    { ...template, id: "expression", type: "expression" },
    { ...template, id: "manual", entrySource: { kind: "manual" } },
    { ...template, id: "due", sync: { nextRefreshAt: "invalid" } },
    { ...template, id: "remaining" },
  ] }));
  const calls = [];
  const scheduler = startIrrScheduler({
    intervalMs: 60_000, available: () => available, read,
    async sync(id) {
      calls.push(id);
      h.entered.resolve();
      await h.lookup.promise;
    },
  });
  t.after(() => scheduler.stop());
  assert.equal(read.mock.callCount(), 0);
  available = true;
  const active = scheduler.run();
  await h.entered.promise;
  assert.equal(scheduler.run(), active);
  available = false;
  h.lookup.resolve();
  await active;
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(calls, ["due"]);
});

test("a transient inventory read or per-Define error cannot disable the next IRR scan", async t => {
  const h = await fixture(t);
  const inventory = await h.store.read();
  const seen = [];
  let reads = 0;
  const scheduler = startIrrScheduler({
    intervalMs: 60_000, available: () => true,
    async read() {
      if (++reads === 1) throw new Error("inventory temporarily unavailable");
      return { ...inventory, defines: [inventory.defines[0], { ...inventory.defines[0], id: "good" }] };
    },
    async sync(id) {
      seen.push(id);
      if (id === "dynamic") throw new Error("registry unavailable");
    },
  });
  t.after(() => scheduler.stop());
  await scheduler.run();
  await scheduler.run();
  assert.deepEqual(seen, ["dynamic", "good"]);
});

test("a busy resolver leaves the scheduled snapshot due for the next scan", async t => {
  const h = await fixture(t);
  const before = await h.store.read();
  const work = h.scheduled("dynamic", Date.now(), new AbortController().signal);
  await h.entered.promise;
  h.lookup.reject(Object.assign(new Error("busy"), { code: "IRR_BUSY", status: 503 }));
  await assert.rejects(work, { code: "IRR_BUSY" });
  assert.equal(h.store.revisionOf(await h.store.read()), h.store.revisionOf(before));
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.calls, []);
});

test("an unavailable scheduler dependency cannot crash the timer and shutdown is idempotent", async t => {
  let attempts = 0;
  const read = t.mock.fn(async () => ({ defines: [] }));
  const options = {
    available() { if (attempts++ === 0) throw new Error("initializing"); return true; },
    read, sync: async () => assert.fail("no Define"),
  };
  assert.throws(() => startIrrScheduler({ ...options, intervalMs: 0 }), RangeError);
  const scheduler = startIrrScheduler({ ...options, intervalMs: 60_000 });
  await scheduler.run();
  await Promise.all([scheduler.stop(), scheduler.stop()]);
  await scheduler.run();
  assert.equal(read.mock.callCount(), 1);
});
