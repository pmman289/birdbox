import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { runtimePath, useLatestRead, useRuntimeQuery } from "../apps/web/src/resources/use-runtime-read.ts";

function fixture(t) {
  const tasks = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const state = scope.run(() => useLatestRead(signal => new Promise((resolve, reject) => {
    tasks.push({ signal, resolve, reject });
  })));
  return { state, tasks, scope };
}

test("closing cancels reads immediately while preserving the last frame until reset", async t => {
  const { state, tasks } = fixture(t);
  const first = state.refresh();
  tasks[0].resolve("visible");
  await first;
  const late = state.refresh();
  state.cancel();
  assert.equal(tasks[1].signal.aborted, true);
  tasks[1].resolve("late");
  await late;
  assert.equal(state.data.value, "visible");
  state.reset();
  assert.equal(state.data.value, null);
  assert.equal(state.loading.value, false);
});

test("inspector supersedes stale successes and failures, including transports ignoring abort", async t => {
  const { state, tasks } = fixture(t);
  const old = state.refresh();
  const slow = state.refresh();
  const current = state.refresh();
  assert.equal(tasks[0].signal.aborted, true);
  tasks[0].resolve("old");
  await old;
  assert.equal(state.loading.value, true);
  assert.equal(state.data.value, null);
  tasks[2].resolve("fresh");
  await current;
  tasks[1].reject(new Error("stale"));
  await slow;
  assert.equal(state.data.value, "fresh");
  assert.equal(state.error.value, "");
  assert.equal(state.loading.value, false);
});

test("a status refresh error keeps only that resource's last result, closing and disposal cancel reads", async t => {
  const { state, tasks, scope } = fixture(t);
  const first = state.refresh();
  tasks[0].resolve({ nodeId: "A" });
  await first;
  const retry = state.refresh();
  tasks[1].reject(new Error("offline"));
  await retry;
  assert.equal(state.error.value, "offline");
  assert.equal(state.data.value.nodeId, "A");
  const late = state.refresh();
  state.reset();
  assert.equal(tasks[2].signal.aborted, true);
  tasks[2].resolve({ nodeId: "B" });
  await late;
  assert.equal(state.data.value, null);
  assert.equal(state.error.value, "");
  const last = state.refresh();
  scope.stop();
  assert.equal(tasks[3].signal.aborted, true);
  tasks[3].resolve("expired");
  await last;
  assert.equal(state.data.value, null);
});

test("opening a route view reads once, typing is local, selection changes read once, closure suppresses reads", async t => {
  const routes = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    routes.push({ url, signal });
    return Response.json({ table: "test-table" });
  });
  const original = globalThis.window;
  globalThis.window = { setTimeout, clearTimeout };
  t.after(() => {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  const scope = effectScope();
  t.after(() => scope.stop());
  const dialog = ref({ open: false });
  const nodeId = ref("");
  const family = ref("ipv4");
  const query = scope.run(() => useRuntimeQuery(dialog, () =>
    runtimePath("/api/kernels/core", { nodeId: nodeId.value, family: family.value, direction: "export" })));
  nodeId.value = "node1";
  family.value = "ipv6";
  dialog.value.open = true;
  query.load();
  await nextTick();
  assert.equal(routes.length, 1);
  assert.equal(routes[0].url, "/api/kernels/core/routes?nodeId=node1&family=ipv6&direction=export");
  query.target.value = " fe80::1%eth1 ";
  assert.equal(routes[0].signal.aborted, true);
  assert.equal(routes.length, 1);
  query.load();
  assert.equal(routes[1].url, routes[0].url + "&target=fe80%3A%3A1%25eth1");
  nodeId.value = "node2";
  assert.equal(routes[1].signal.aborted, true);
  assert.equal(routes.length, 3);
  assert.match(routes[2].url, /nodeId=node2/);
  nodeId.value = "";
  assert.equal(routes[2].signal.aborted, true);
  assert.equal(routes.length, 3);
  dialog.value.open = false;
  nodeId.value = "node3";
  await nextTick();
  assert.equal(routes.length, 3);
});
