import assert from "node:assert/strict";
import test from "node:test";
import { effectScope } from "vue";
import { ospfChangeRequest } from "../apps/web/src/ospf/use-ospf-changes.ts";
import { useOspfDomainList } from "../apps/web/src/ospf/use-ospf-domain-list.ts";

const draft = Object.freeze({
  id: "edge/router", name: "Edge", nodeConfigs: [], links: [],
  inventoryRevision: 8, draftSavedAt: "2026-10-25T12:00:00Z",
});
const ticket = { previewId: "reviewed", candidateHash: "candidate" };
const domainList = inventoryRevision => ({ domains: [], inventoryRevision });

test("a draft can be updated without a ticket and applied using POST until an active OSPF domain exists", () => {
  assert.deepEqual(ospfChangeRequest("draft", draft, null, false), {
    path: "/api/ospf", method: "POST", payload: { ...draft, mode: "draft" },
  });
  assert.deepEqual(ospfChangeRequest("draft", draft, draft.id, false, ticket), {
    path: "/api/ospf/edge%2Frouter", method: "PUT", payload: { ...draft, mode: "draft" },
  });
  const payload = { ...draft, mode: "apply", ...ticket };
  assert.deepEqual(ospfChangeRequest("apply", draft, draft.id, false, ticket), {
    path: "/api/ospf", method: "POST", payload,
  });
  assert.deepEqual(ospfChangeRequest("apply", draft, draft.id, true, ticket), {
    path: "/api/ospf/edge%2Frouter", method: "PUT", payload,
  });
});

test("an OSPF apply requires both preview fields and deleting only sends the selected domain's versions", () => {
  assert.throws(() => ospfChangeRequest("apply", draft, null, false, null), /预检/);
  assert.throws(() => ospfChangeRequest("apply", draft, draft.id, true, { previewId: "p" }), /预检/);
  assert.throws(() => ospfChangeRequest("delete", draft, null, false), /请选择/);
  assert.deepEqual(ospfChangeRequest("delete", draft, draft.id, true, ticket), {
    path: "/api/ospf/edge%2Frouter", method: "DELETE",
    payload: { inventoryRevision: 8, draftSavedAt: draft.draftSavedAt, draftOnly: false },
  });
  assert.deepEqual(ospfChangeRequest("delete", draft, draft.id, false).payload, {
    inventoryRevision: 8, draftSavedAt: draft.draftSavedAt, draftOnly: true,
  });
});

function domainFixture(t, flushLayout = async () => {}) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const requests = [];
  const selections = [];
  const state = scope.run(() => useOspfDomainList({
    flushLayout,
    read(signal) {
      const task = Promise.withResolvers();
      requests.push({ ...task, signal });
      return task.promise;
    },
    select: (snapshot, preferActive) => selections.push([snapshot.inventoryRevision, preferActive]),
  }));
  return { state, requests, selections, dispose: () => scope.stop() };
}

test("reconciled OSPF snapshots supersede loads waiting on a slow layout patch without rereading inventory", async t => {
  const layout = Promise.withResolvers();
  const { state, requests, selections } = domainFixture(t, () => layout.promise);
  const first = state.load();
  const saved = state.load(domainList(11), true);
  assert.equal(state.status.value, "loading");
  assert.deepEqual(selections, []);
  layout.resolve();
  await Promise.all([first, saved]);
  assert.deepEqual(requests, []);
  assert.deepEqual(selections, [[11, true]]);
  assert.equal(state.status.value, "ready");
});

test("late failed and successful OSPF reads cannot revert a newer selection even after disposal", async t => {
  const { state, requests, selections, dispose } = domainFixture(t);
  const first = state.load();
  await Promise.resolve();
  const second = state.load();
  await Promise.resolve();
  const third = state.load();
  await Promise.resolve();
  assert.deepEqual(requests.map(task => task.signal.aborted), [true, true, false]);
  requests[2].resolve(domainList(8));
  await third;
  requests[1].reject(new Error("late failure"));
  requests[0].resolve(domainList(7));
  await Promise.all([first, second]);
  assert.equal(state.snapshot.value.inventoryRevision, 8);
  assert.equal(state.status.value, "ready");
  assert.equal(state.error.value, "");
  const last = state.load();
  await Promise.resolve();
  dispose();
  assert.equal(requests[3].signal.aborted, true);
  requests[3].resolve(domainList(9));
  await last;
  assert.deepEqual(selections, [[8, false]]);
});

test("OSPF keeps the current selection when a readback is older or belongs to another draft", async t => {
  const { state, selections } = domainFixture(t);
  const domain = { ...draft, layout: {} };
  const commit = { operation: "draft", id: draft.id, inventoryRevision: 8, savedAt: draft.draftSavedAt };
  const response = {
    domains: [domain], inventoryRevision: 8, inventory: { ospfDomains: [] },
    drafts: { [domain.id]: { domain, inventoryRevision: 8, savedAt: commit.savedAt } },
  };
  assert.equal(await state.load(domainList(7)), true);
  for (const stale of [
    { ...response, inventoryRevision: 7 }, { ...response, drafts: {} },
    { ...response, drafts: { [domain.id]: { ...response.drafts[domain.id], savedAt: "2026-10-25T12:00:01Z" } } },
  ]) {
    assert.equal(await state.load(stale, false, commit), false);
    assert.equal(state.snapshot.value.inventoryRevision, 7);
    assert.equal(state.status.value, "ready");
    assert.match(state.error.value, /回执不一致/);
  }
  assert.equal(await state.load(response, false, commit), true);
  assert.deepEqual(selections, [[7, false], [8, false]]);
});

test("an incomplete OSPF list cannot replace a versioned workspace or authorize a write", async t => {
  const { state, selections } = domainFixture(t);
  await state.load(domainList(4));
  for (const value of [null, undefined, 0, -1, "4", 4.5]) {
    assert.equal(await state.load(domainList(value)), false);
    assert.match(state.error.value, /库存版本/);
    assert.equal(state.snapshot.value.inventoryRevision, 4);
    assert.equal(state.status.value, "error");
  }
  assert.deepEqual(selections, [[4, false]]);
});
