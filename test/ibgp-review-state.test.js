import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { ApiError } from "../apps/web/src/shared/api-client.ts";
import { useIbgpReview } from "../apps/web/src/ibgp/use-ibgp-review.ts";
import { ibgpApplyRequest } from "../apps/web/src/ibgp/use-ibgp-changes.ts";
import { useIbgpDomainList } from "../apps/web/src/ibgp/use-ibgp-domain-list.ts";
import { useIbgpLayout } from "../apps/web/src/ibgp/use-ibgp-layout.ts";

function domain() {
  return {
    id: "core", name: "Core", members: [{ nodeId: "a" }, { nodeId: "b" }, { nodeId: "free" }],
    layout: { a: { x: 10, y: 20 }, free: { x: 70, y: 80 } },
    adjacencies: [{ leftNodeId: "a", rightNodeId: "b" }],
  };
}

function candidate() {
  const normalized = domain();
  normalized.members.pop();
  return {
    inventoryRevision: 7, previewId: "p", candidateHash: "hash", domain: normalized, valid: true,
    sessions: [{ id: "left", bgp: { password: "masked" } }], affectedNodeIds: ["a"],
    configs: [{ nodeId: "a", checked: true, validation: { ok: true } }], sides: [{ side: "left" }],
  };
}

function fixture(t) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const requests = [];
  const active = ref(true);
  const revision = ref(7);
  const draft = ref(domain());
  const sessions = ref({ left: { id: "left", bgp: { password: "typed" } } });
  const conflict = ref(false);
  const review = scope.run(() => useIbgpReview({
    active: () => active.value, blocked: () => conflict.value, revision: () => revision.value,
    draft: () => draft.value, sessions: () => sessions.value, selectedId: () => draft.value.id,
    stored: () => undefined,
    conflict: () => { conflict.value = true; },
    read(body, signal) {
      const task = Promise.withResolvers();
      requests.push({ ...task, body: JSON.parse(body), signal });
      return task.promise;
    },
  }));
  return { review, active, sessions, revision, conflict, draft, requests, dispose: () => scope.stop() };
}

test("iBGP preflight keeps typed credentials and ignores layout changes, while a revision or session edit revokes approval", async t => {
  const { review, requests, sessions, revision, draft } = fixture(t);
  const first = review.run();
  assert.deepEqual(requests[0].body.members, [{ nodeId: "a" }, { nodeId: "b" }]);
  assert.equal(requests[0].body.sessionUpdates[0].bgp.password, "typed");
  draft.value.layout.a.x = 99;
  requests[0].resolve(candidate());
  await first;
  assert.equal(sessions.value.left.bgp.password, "typed");
  assert.deepEqual(review.sides.value, [{ side: "left" }]);
  const request = ibgpApplyRequest("core", review.accepted.value, draft.value.layout);
  assert.equal(request.path, "/api/ibgp-domains/core");
  assert.equal(request.method, "PUT");
  assert.equal(request.payload.sessionUpdates[0].bgp.password, "masked");
  assert.deepEqual(request.payload.layout, { a: { x: 99, y: 20 } });
  assert.equal(request.saveExtraPositions, false);
  assert.equal(ibgpApplyRequest(null, review.accepted.value, draft.value.layout).saveExtraPositions, true);
  assert.throws(() => ibgpApplyRequest("other", candidate(), draft.value.layout), /预检/);
  sessions.value.left.bgp.password = "edited";
  assert.equal(review.accepted.value, null);
  // Retrying in the same turn must not be cancelled by the previous invalidation.
  const next = review.run();
  requests[1].resolve(candidate());
  await next;
  assert.ok(review.accepted.value);
  revision.value++;
  assert.equal(review.accepted.value, null);
  await nextTick();
  assert.deepEqual(review.sides.value, []);
});

test("superseded, inactive and disposed iBGP requests cannot publish results or conflict messages", async t => {
  const { review, requests, active, conflict, draft, dispose } = fixture(t);
  const first = review.run();
  const second = review.run();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].reject(new ApiError("old", { code: "STATE_CONFLICT" }));
  await first;
  assert.equal(conflict.value, false);
  assert.equal(review.pending.value, true);
  draft.value.name = "Changed";
  await nextTick();
  assert.equal(requests[1].signal.aborted, true);
  requests[1].resolve(candidate());
  await second;
  assert.equal(review.reviewed.value, null);
  const third = review.run();
  active.value = false;
  await nextTick();
  assert.equal(requests[2].signal.aborted, true);
  requests[2].reject(new Error("hidden workspace"));
  await third;
  assert.equal(review.error.value, "");
  active.value = true;
  const last = review.run();
  dispose();
  assert.equal(requests[3].signal.aborted, true);
  requests[3].resolve(candidate());
  await last;
  assert.equal(review.pending.value, false);
  assert.equal(review.reviewed.value, null);
});

test("a valid flag alone never enables iBGP apply with missing, stale or inconsistent preview evidence", async t => {
  const { review, requests, conflict } = fixture(t);
  for (const patch of [
    { candidateHash: "" }, { previewId: "" }, { inventoryRevision: 6 }, { domain: { id: "another" } },
    { configs: [] }, { configs: [{ nodeId: "a", checked: false, validation: { ok: true } }] },
    { affectedNodeIds: ["a", "b"] }, { configs: [{ nodeId: "a", validation: { ok: false } }] },
  ]) {
    const running = review.run();
    requests.at(-1).resolve({ ...candidate(), ...patch });
    await running;
    assert.equal(review.accepted.value, null);
    assert.match(review.error.value, /预检凭据/);
  }
  const invalid = review.run();
  requests.at(-1).resolve({ ...candidate(), valid: false });
  await invalid;
  assert.equal(review.accepted.value, null);
  assert.equal(review.reviewed.value.valid, false);
  const latest = review.run();
  requests.at(-1).reject(new ApiError("version changed", { code: "STATE_CONFLICT" }));
  await latest;
  assert.equal(conflict.value, true);
  assert.equal(review.error.value, "version changed");
});

test("a delayed iBGP layout response only updates the requested position on a matching draft", async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const requests = [];
  let draft = domain();
  const stored = domain();
  const layout = scope.run(() => useIbgpLayout({
    selectedId: () => draft.id, draft: () => draft, stored: () => stored, blocked: () => false,
    report: message => assert.fail(message),
    write(id, positions) {
      const task = Promise.withResolvers();
      requests.push({ ...task, id, positions });
      return task.promise;
    },
  }));
  const first = layout.save("a");
  assert.deepEqual(requests[0].positions, { a: { x: 10, y: 20 } });
  draft.layout.a.x = 99;
  draft.layout.free.x = 55;
  requests[0].resolve({ domain: domain() });
  await first;
  assert.equal(draft.layout.a.x, 99);
  assert.equal(draft.layout.free.x, 55);
  assert.equal(stored.layout.a.x, 10);
  const second = layout.save("a");
  draft = domain();
  requests[1].resolve({});
  await second;
  assert.equal(stored.layout.a.x, 99);
  assert.equal(draft.layout.a.x, 10);
  const stale = layout.save("free");
  draft = domain();
  requests[2].reject(new Error("old view"));
  await stale;
  assert.equal(layout.pending.value, false);
});

test("automatic iBGP reloads respect edits during flight and comparisons never advance the baseline implicitly", async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const requests = [];
  const active = ref(true);
  const clean = ref(true);
  let selected = 0;
  const state = scope.run(() => useIbgpDomainList({
    active: () => active.value, canReload: () => clean.value, select: () => { selected++; },
    read(signal) {
      const task = Promise.withResolvers();
      requests.push({ ...task, signal });
      return task.promise;
    },
  }));
  const snapshot = inventoryRevision => ({ domains: [domain()], inventory: {}, inventoryRevision });
  clean.value = false;
  requests[0].resolve(snapshot(3));
  await nextTick();
  assert.equal(selected, 0);
  assert.equal(state.inventoryRevision.value, undefined);
  clean.value = true;
  state.reloadKey.value++;
  await nextTick();
  requests[1].resolve(snapshot(4));
  await nextTick();
  assert.equal(selected, 1);
  state.conflict.value = true;
  state.compareLatest();
  requests[2].resolve(snapshot(5));
  await nextTick();
  assert.equal(state.inventoryRevision.value, 4);
  assert.equal(state.latestContext.value.inventoryRevision, 5);
  state.adopt(state.latestContext.value);
  assert.equal(state.conflict.value, false);
  assert.equal(state.inventoryRevision.value, 5);
  assert.equal(state.latestContext.value, null);
});
