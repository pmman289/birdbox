import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, reactive } from "vue";

import { ApiError } from "../apps/web/src/shared/api-client.ts";
import { draftFromResource, policyBody, signatureOfDraft } from "../apps/web/src/resources/policy-draft.ts";
import { usePolicyChanges } from "../apps/web/src/resources/use-policy-changes.ts";
import { usePolicyReview } from "../apps/web/src/resources/use-policy-review.ts";
import { useIrrPreview } from "../apps/web/src/resources/use-irr-preview.ts";

const policy = {
  id: "customer", label: "Customer", name: "CUSTOMER", nodeIds: ["edge"], enabled: true,
  type: "cidr4", entries: ["192.0.2.0/24"], entrySource: { kind: "manual" },
};
const scopeNodes = [{ id: "edge", name: "Edge", transport: "local" }];
const context = (resource = policy, inventoryRevision = 11) => ({ inventoryRevision, resource, references: [], scopeNodes });
const candidate = (patch = {}) => ({
  ...context(), valid: true, previewId: "review", candidateHash: "candidate", ...patch,
  configs: patch.configs ?? [{ nodeId: "edge", config: "candidate", diff: "+ candidate", validation: { ok: true } }],
});

function fixture(t) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const draft = reactive(draftFromResource(null));
  const reads = [], previews = [], writes = [], accepted = [], errors = [];
  const onError = error => errors.push(error);
  function delay(queue, fields) {
    const task = Promise.withResolvers();
    queue.push({ ...fields, ...task });
    return task.promise;
  }
  const review = scope.run(() => usePolicyReview({
    draft, onError,
    readContext: (path, signal) => delay(reads, { path, signal }),
    preview: (path, body, signal) => delay(previews, { path, body: JSON.parse(body), signal }),
  }));
  const changes = scope.run(() => usePolicyChanges({
    review, onError,
    write: request => delay(writes, { ...request, body: JSON.parse(request.body) }),
    onSuccess: async (method, result, resource) => accepted.push([method, result, resource]),
  }));
  async function open(resource = policy) {
    review.begin("defines", resource);
    const loading = review.loadContext();
    reads.at(-1).resolve(context(resource));
    await loading;
  }
  async function inspect(result = candidate()) {
    const loading = review.inspect(false);
    previews.at(-1).resolve(result);
    await loading;
  }
  return { scope, draft, review, changes, reads, previews, writes, accepted, errors, open, inspect };
}

test("policy signatures use only active fields and local edits do not mutate the inventory scope", () => {
  const draft = draftFromResource(policy);
  const original = signatureOfDraft("defines", draft);
  draft.asSet = "AS-TEST";
  assert.equal(signatureOfDraft("defines", draft), original);
  draft.nodeIds.push("second");
  assert.deepEqual(policy.nodeIds, ["edge"]);
  assert.notEqual(signatureOfDraft("defines", draft), original);
  draft.type = "expression";
  draft.source = "64512";
  const expression = policyBody("defines", draft, 8);
  assert.equal(expression.value, "64512");
  assert.equal(Object.hasOwn(expression, "entrySource"), false);
  const filter = policyBody("filters", draft, 9);
  assert.equal(filter.source, "64512");
  assert.equal(Object.hasOwn(filter, "type"), false);
});

test("closed and superseded policy contexts cannot install a stale baseline or overwrite errors", async t => {
  const { review, reads, scope } = fixture(t);
  const signal = review.begin("defines", policy);
  const slow = review.loadContext();
  review.begin("functions", null);
  assert.equal(signal.aborted, true);
  assert.equal(reads[0].signal.aborted, true);
  const fresh = review.loadContext();
  reads[0].resolve(context());
  await slow;
  assert.equal(review.contextPending.value, true);
  assert.equal(review.inventoryRevision.value, null);
  assert.equal(reads[1].path, "/api/functions/editor-context");
  reads[1].resolve(context(null, 18));
  await fresh;
  assert.equal(review.inventoryRevision.value, 18);
  const late = review.loadContext(true);
  scope.stop();
  reads[2].reject(new Error("late failure"));
  await late;
  assert.equal(reads[2].signal.aborted, true);
  assert.equal(review.editorError.value, "");
  assert.equal(review.ready(), false);
});

for (const kind of ["defines", "functions", "filters"]) {
  test(`${kind} keeps its reserved target through invalid or older comparisons`, async t => {
    const { draft, review, reads, changes, writes } = fixture(t);
    review.begin(kind, null);
    const load = review.loadContext();
    reads.at(-1).resolve(context(null));
    await load;
    draft.label = "保留此草稿";
    review.reconciliationId.value = policy.id;
    review.conflict.value = true;
    const compare = async value => {
      const read = review.loadContext(true);
      assert.equal(reads.at(-1).path, `/api/${kind}/editor-context?id=customer`);
      reads.at(-1).resolve(value);
      await read;
      review.keepDraft();
    };
    for (const value of [
      null, {}, { ...context(), resource: undefined }, context({ ...policy, id: "wrong" }),
      context(policy, 10), context(policy, "12"), context(null, 0), context(null, 1.5),
      { ...context(), scopeNodes: undefined }, { ...context(), scopeNodes: [...scopeNodes, ...scopeNodes] },
      { ...context(), references: [{}] }, { ...context(), references: null },
    ]) {
      await compare(value);
      assert.equal(review.editingId.value, null);
      assert.equal(review.reconciliationId.value, policy.id);
      assert.equal(review.inventoryRevision.value, 11);
      assert.equal(review.comparison.value, null);
      assert.ok(review.editorError.value);
      assert.equal(review.ready(), false);
      await changes.submit("apply");
      assert.equal(draft.label, "保留此草稿");
    }
    assert.deepEqual(writes, []);
    await compare(context(null, 12));
    assert.equal(review.ready(), true);
    assert.equal(review.inventoryRevision.value, 12);
    assert.equal(review.reconciliationId.value, null);
  });
}

test("policy previews must match the live signature, version, candidate and successful node checks", async t => {
  const { draft, review, changes, previews, writes, errors, open, inspect } = fixture(t);
  await open();
  const late = review.inspect(false);
  draft.source = "198.51.100.0/24";
  assert.equal(previews[0].signal.aborted, true);
  previews[0].resolve(candidate());
  await late;
  assert.equal(review.preview.value, null);
  for (const patch of [
    { candidateHash: "" }, { previewId: "" }, { resource: { ...policy, id: "other" } },
    { resource: { ...policy, nodeIds: null } }, { resource: { ...policy, nodeIds: [] } },
    { inventoryRevision: 12 }, { configs: [] }, { configs: [{ ...candidate().configs[0], validation: { ok: false } }] },
    { configs: [{ ...candidate().configs[0], nodeId: "different" }] }, { configs: Array(2).fill(candidate().configs[0]) },
    { configs: [{ nodeId: "edge", validation: { ok: true } }] }, { valid: "true" }, { previewId: "   " },
  ]) {
    await inspect(candidate(patch));
    assert.match(review.editorError.value, /预检凭据/);
    await changes.submit("apply");
    assert.equal(review.preview.value, null);
  }
  assert.equal(errors.length, 13);
  await inspect(candidate({ valid: false, previewId: "" }));
  assert.equal(review.preview.value.valid, false);
  await changes.submit("apply");
  assert.deepEqual(writes, []);
  await inspect();
  draft.nodeIds.pop();
  assert.equal(review.preview.value, null);
});

test("an unacknowledged create is compared by candidate ID and explicitly kept as an update, never repeated", async t => {
  const { draft, review, changes, reads, writes, accepted, open, inspect } = fixture(t);
  await open(null);
  Object.assign(draft, draftFromResource(policy));
  await inspect();
  const write = changes.submit("apply");
  await changes.submit("apply");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "POST");
  assert.equal(writes[0].body.previewId, "review");
  writes[0].reject(new ApiError("interrupted", { unknownOutcome: true }));
  await write;
  assert.equal(review.conflict.value, true);
  assert.equal(review.preview.value, null);
  assert.equal(review.reconciliationId.value, policy.id);
  assert.deepEqual(accepted, []);
  const comparison = review.loadContext(true);
  assert.equal(reads[1].path, "/api/defines/editor-context?id=customer");
  reads[1].resolve(context(policy, 12));
  await comparison;
  assert.equal(review.inventoryRevision.value, 11);
  review.keepDraft();
  assert.equal(review.editingId.value, policy.id);
  assert.equal(review.dirty.value, false);
  assert.equal(review.inventoryRevision.value, 12);
  await changes.submit("apply");
  assert.equal(writes.length, 1);
  await inspect(candidate({ inventoryRevision: 12 }));
  const update = changes.submit("apply");
  assert.equal(writes[1].method, "PUT");
  assert.equal(writes[1].body.inventoryRevision, 12);
  writes[1].resolve({ inventoryRevision: 13 });
  await update;
  assert.equal(accepted.length, 1);
});

test("unknown policy deletion blocks mutation until comparison, then the preserved draft becomes a create", async t => {
  const { draft, review, changes, reads, writes, open, inspect } = fixture(t);
  await open();
  draft.label = "My edit";
  await inspect();
  const removal = changes.submit("remove");
  assert.equal(writes[0].method, "DELETE");
  assert.deepEqual(writes[0].body, { inventoryRevision: 11 });
  writes[0].reject(new ApiError("interrupted", { unknownOutcome: true }));
  await removal;
  assert.match(review.editorError.value, /删除结果/);
  await changes.submit("remove");
  assert.equal(writes.length, 1);
  assert.equal(review.preview.value, null);
  const comparison = review.loadContext(true);
  reads.at(-1).resolve(context(null, 12));
  await comparison;
  review.keepDraft();
  assert.equal(draft.label, "My edit");
  assert.equal(review.editingId.value, null);
  assert.equal(review.dirty.value, true);
  assert.equal(review.ready(), true);
});

test("IRR test expansions stay independent from saved entries and stale source changes cancel both successes and failures", async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const draft = reactive(draftFromResource(policy));
  draft.entrySourceKind = "irr-as-set";
  draft.asSet = "AS-TEST";
  const requests = [];
  const irr = scope.run(() => useIrrPreview(draft, (body, signal) => {
    const task = Promise.withResolvers();
    requests.push({ ...task, body: JSON.parse(body), signal });
    return task.promise;
  }));
  const signature = signatureOfDraft("defines", draft);
  const first = irr.expand();
  requests[0].resolve({ entries: ["198.51.100.0/24"], count: 1 });
  assert.equal(await first, 1);
  assert.deepEqual(irr.entries.value, ["198.51.100.0/24"]);
  assert.equal(draft.source, "192.0.2.0/24");
  assert.equal(signatureOfDraft("defines", draft), signature);
  draft.asSet = "AS-OTHER";
  assert.equal(irr.entries.value, null);
  const other = irr.expand();
  const latest = irr.expand();
  requests[1].reject(new Error("old expansion"));
  await other;
  assert.equal(irr.pending.value, true);
  draft.entrySourceKind = "manual";
  assert.equal(requests[2].signal.aborted, true);
  requests[2].resolve({ entries: ["192.0.2.0/24"], count: 1 });
  await latest;
  assert.equal(irr.entries.value, null);
  assert.equal(irr.pending.value, false);
});

test("competing manual prefixes merge against latest scope and protect subsequent removals for each preview", async t => {
  const h = fixture(t);
  await h.open();
  const other = "198.51.100.0/25", mine = "203.0.113.0/24{24,28}";
  h.draft.source += "\n" + mine;
  const latest = { ...policy, entries: [...policy.entries, other], label: "Latest" };
  const loading = h.review.loadContext(true);
  h.reads.at(-1).resolve(context(latest, 12));
  await loading;
  const delta = h.review.prefixComparison.value;
  assert.deepEqual(delta.mine, [mine]);
  assert.deepEqual(delta.theirs, [other]);
  assert.deepEqual(delta.pendingRemoval, [other]);
  h.review.keepDraft(true);
  assert.equal(h.draft.source, [...latest.entries, mine].join("\n"));
  assert.equal(h.draft.label, "Latest");
  assert.equal(h.review.inventoryRevision.value, 12);
  await h.inspect(candidate({ inventoryRevision: 12, resource: { ...latest, entries: [...latest.entries, mine] } }));
  assert.equal(h.review.removalBlocked.value, false);
  h.draft.source = mine;
  const removes = candidate({ inventoryRevision: 12, resource: { ...latest, entries: [mine] } });
  await h.inspect(removes);
  assert.deepEqual(h.review.remoteRemovals.value, [other]);
  await h.changes.submit("apply");
  assert.equal(h.writes.length, 0);
  h.review.removalReviewed.value = true;
  assert.equal(h.review.removalBlocked.value, false);
  await h.inspect(removes);
  assert.equal(h.review.removalBlocked.value, true);
});

test("a removed prefix or conflicting simultaneous label edits cannot auto-merge", async t => {
  const h = fixture(t);
  await h.open();
  h.draft.source = "203.0.113.0/24";
  const read = h.review.loadContext(true);
  h.reads.at(-1).resolve(context({ ...policy, label: "Other", entries: [...policy.entries, "198.51.100.0/25"] }, 12));
  await read;
  assert.equal(h.review.prefixComparison.value.merged, null);
  h.draft.label = "Mine";
  h.draft.source += "\n" + policy.entries[0];
  h.review.keepDraft(true);
  assert.equal(h.review.conflict.value, true);
  assert.equal(h.draft.label, "Mine");
});
