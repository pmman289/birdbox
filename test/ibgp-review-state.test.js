import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { ApiError } from "../apps/web/src/shared/api-client.ts";
import { useIbgpReview } from "../apps/web/src/ibgp/use-ibgp-review.ts";
import { ibgpApplyRequest } from "../apps/web/src/ibgp/use-ibgp-changes.ts";
import { useIbgpDomainList } from "../apps/web/src/ibgp/use-ibgp-domain-list.ts";
import { completeReview, matchesCommittedReview } from "../apps/web/src/ibgp/review-evidence.ts";
import { defaultBgpOptions, defaultChannel } from "../apps/web/src/sessions/session-draft.ts";
import { normalizeSession } from "../src/bird-session.ts";
import { useIbgpLayout } from "../apps/web/src/ibgp/use-ibgp-layout.ts";

function domain() {
  return {
    id: "core", name: "Core", asn: 64512,
    members: [{ nodeId: "a", address: "10.0.0.1" }, { nodeId: "b", address: "10.0.0.2" }, { nodeId: "free", address: "10.0.0.3" }],
    layout: { a: { x: 10, y: 20 }, free: { x: 70, y: 80 } },
    adjacencies: [{ id: "ab", leftNodeId: "a", rightNodeId: "b", leftSessionId: "left", rightSessionId: "right", enabled: true }],
  };
}

function pair(password = "typed") {
  return ["left", "right"].map((side, index) => ({
    id: side, nodeId: index ? "b" : "a", protocolName: "ibgp_" + side, peerId: "peer_" + side,
    localAddress: "10.0.0." + (index + 1), localPort: 179, localAsn: 64512, enabled: true, sessionType: "ibgp",
    managedBy: { kind: "ibgp-domain", adjacencyId: "ab", domainId: "core" },
    bgp: { ...defaultBgpOptions(), connectionMode: "multihop", authentication: "md5", password },
    channels: { ipv4: defaultChannel(), ipv6: defaultChannel() },
  }));
}

function candidate() {
  const normalized = domain();
  normalized.members.pop();
  delete normalized.layout.free;
  const sessions = pair("********").map(item => normalizeSession(item));
  const sides = sessions.map(session => ({
    session: structuredClone(session), nodeId: session.nodeId, nodeName: session.nodeId, side: session.id,
    config: "protocol bgp " + session.protocolName + " {}", validation: { ok: true, stdout: "", stderr: "" },
  }));
  const { nodeName, nodeId, config, validation } = sides[0];
  return {
    inventoryRevision: 7, previewId: "p", candidateHash: "hash", domain: normalized, valid: true,
    sessions, affectedNodeIds: ["a"], unchangedNodeIds: ["b"], sides,
    configs: [{ nodeName, nodeId, checked: true, config, previousConfig: "# old", diff: "+ " + config, validation: { ...validation } }],
  };
}

function fixture(t, saved) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const requests = [];
  const active = ref(true);
  const revision = ref(7);
  const draft = ref(domain());
  const sessions = ref(Object.fromEntries(pair().map(session => [session.id, session])));
  const conflict = ref(false);
  const removed = ref(new Set());
  const review = scope.run(() => useIbgpReview({
    active: () => active.value, blocked: () => conflict.value, revision: () => revision.value,
    draft: () => draft.value, sessions: () => sessions.value, selectedId: () => draft.value.id,
    stored: () => saved, removed: () => removed.value,
    conflict: () => { conflict.value = true; },
    read(body, signal) {
      const task = Promise.withResolvers();
      requests.push({ ...task, body: JSON.parse(body), signal });
      return task.promise;
    },
  }));
  return { review, active, removed, sessions, revision, conflict, draft, requests, dispose: () => scope.stop() };
}

test("iBGP preflight keeps typed credentials and ignores layout changes, while a revision or session edit revokes approval", async t => {
  const { review, requests, sessions, revision, draft } = fixture(t);
  const first = review.run();
  assert.deepEqual(requests[0].body.members, candidate().domain.members);
  assert.equal(requests[0].body.sessionUpdates[0].bgp.password, "typed");
  draft.value.layout.a.x = 99;
  requests[0].resolve(candidate());
  await first;
  assert.equal(sessions.value.left.bgp.password, "typed");
  assert.deepEqual(review.sides.value, candidate().sides);
  const request = ibgpApplyRequest("core", review.accepted.value, draft.value.layout);
  assert.equal(request.path, "/api/ibgp-domains/core");
  assert.equal(request.method, "PUT");
  assert.equal(request.payload.sessionUpdates[0].bgp.password, "********");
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
  await comparisonSettled();
  assert.equal(state.inventoryRevision.value, 4);
  assert.equal(state.latestContext.value.inventoryRevision, 5);
  assert.throws(() => state.adopt(snapshot(undefined)), /库存版本/);
  assert.equal(state.inventoryRevision.value, 4);
  state.adopt(state.latestContext.value);
  assert.equal(state.conflict.value, false);
  assert.equal(state.inventoryRevision.value, 5);
  assert.equal(state.latestContext.value, null);
  state.conflict.value = true;
  state.compareLatest();
  requests[3].resolve(snapshot(0));
  await comparisonSettled();
  assert.equal(state.latestContext.value, null);
  assert.match(state.comparisonError.value, /库存版本/);
  assert.equal(state.inventoryRevision.value, 5);
  function comparisonSettled() { return new Promise(resolve => setImmediate(resolve)); }
});

test("iBGP preflight rejects duplicate, incomplete and stale evidence even with a current ticket and target", () => {
  const input = { domain: candidate().domain, sessions: pair(), previousIds: ["a", "b"], revision: 7 };
  assert.equal(completeReview(input, candidate()), true);
  const corruptions = {
    wrongType: item => { item.valid = 1; },
    oldName: item => { item.domain.name = "Older"; },
    oldAsn: item => { item.domain.asn++; },
    otherEndpoint: item => { item.domain.members[1].address = "10.0.0.99"; },
    repeatedMember: item => { item.domain.members[1] = item.domain.members[0]; },
    wrongPair: item => { item.domain.adjacencies[0].enabled = false; },
    duplicateChanged: item => { item.affectedNodeIds.push("a"); },
    repeatedNode: item => { item.unchangedNodeIds.push("a"); },
    missingNode: item => { delete item.unchangedNodeIds; },
    foreignNode: item => { item.unchangedNodeIds[0] = "outside"; },
    missingDiff: item => { delete item.configs[0].diff; },
    emptyDiff: item => { item.configs[0].diff = "  "; },
    repeatedConfig: item => { item.configs.push(item.configs[0]); },
    unchecked: item => { delete item.configs[0].checked; },
    noPrevious: item => { delete item.configs[0].previousConfig; },
    unexpectedConfig: item => { item.configs[0].nodeId = "b"; },
    otherConfig: item => { item.configs[0].config = "protocol bgp obsolete {}"; },
    incompleteConfigResult: item => { delete item.configs[0].validation.stdout; },
    missingSession: item => { item.sessions.pop(); },
    repeatedSession: item => { item.sessions[1] = item.sessions[0]; },
    wrongOwner: item => { item.sessions[0].managedBy.domainId = "other"; },
    missingSide: item => { item.sides.pop(); },
    repeatedSide: item => { item.sides[1] = item.sides[0]; },
    otherSide: item => { item.sides[0].side = "right"; },
    otherNode: item => { item.sides[0].nodeId = "b"; },
    otherProtocol: item => { item.sides[1].config = "protocol bgp other {}"; },
    sideFailure: item => { item.sides[1].validation.ok = false; },
    oldPort: item => { item.sides[1].session.localPort = item.sessions[1].localPort = 1179; },
    oldPolicy: item => {
      item.sides[1].session.channels.ipv4.enabled = item.sessions[1].channels.ipv4.enabled = false;
    },
    oldKeyState: item => {
      item.sides[0].session.bgp.password = item.sessions[0].bgp.password = null;
    },
  };
  for (const [name, corrupt] of Object.entries(corruptions)) {
    const item = candidate();
    corrupt(item);
    assert.equal(completeReview(input, item), false, name);
  }
});

test("iBGP evidence covers old and new members once and accepts omitted unchanged lists only for full checks", () => {
  const input = { domain: candidate().domain, sessions: pair(), previousIds: ["retired", "a"], revision: 7 };
  const result = candidate();
  assert.equal(completeReview(input, result), false);
  result.unchangedNodeIds.push("retired");
  assert.equal(completeReview(input, result), true);
  result.affectedNodeIds.push("b", "retired");
  result.configs.push({ ...result.configs[0], nodeId: "b", nodeName: "b", config: result.sides[1].config },
    { ...result.configs[0], nodeId: "retired", nodeName: "Retired", config: "# no sessions" });
  assert.equal(completeReview(input, result), false);
  delete result.unchangedNodeIds;
  assert.equal(completeReview(input, result), true);
  result.configs.reverse();
  result.sides.reverse();
  result.sessions.reverse();
  assert.equal(completeReview(input, result), true);
});

test("iBGP accepts metadata-only changes and normalized session values for disabled pairs", () => {
  const input = { domain: candidate().domain, sessions: pair(), previousIds: ["a", "b"], revision: 7 };
  const result = candidate();
  result.domain.asn = input.domain.asn = 64513;
  result.domain.adjacencies[0].enabled = input.domain.adjacencies[0].enabled = false;
  result.affectedNodeIds = [];
  result.configs = [];
  result.unchangedNodeIds = ["a", "b"];
  for (const session of result.sessions) {
    session.enabled = false;
    session.localAsn = 64513;
  }
  result.sides.forEach((side, i) => {
    side.config = "";
    side.session = structuredClone(result.sessions[i]);
  });
  assert.equal(completeReview(input, result), true);
  result.sides[0].config = "protocol bgp ibgp_left {}";
  assert.equal(completeReview(input, result), false);
});

test("iBGP failed node validation preserves the diagnostic and diff even with a contradictory success flag", async t => {
  const { review, requests } = fixture(t);
  for (const valid of [true, false]) {
    const result = candidate();
    result.valid = valid;
    result.configs[0].validation = { ok: false, stderr: "syntax line 20", stdout: "" };
    const pending = review.run();
    requests.at(-1).resolve(result);
    await pending;
    assert.equal(review.accepted.value, null);
    assert.equal(review.reviewed.value.valid, false);
    assert.equal(review.reviewed.value.configs[0].validation.stderr, "syntax line 20");
    assert.equal(review.reviewed.value.configs[0].diff, result.configs[0].diff);
  }
});

test("iBGP review signature follows saved membership removals and ignores unused canvas fields", async t => {
  const { review, draft, removed, requests } = fixture(t, domain());
  assert.equal(review.configured.value.members.length, 3);
  removed.value.add("free");
  const first = review.run();
  const result = candidate();
  result.unchangedNodeIds.push("free");
  assert.deepEqual(requests[0].body.members, result.domain.members);
  requests[0].resolve(result);
  await first;
  assert.equal(review.accepted.value, result);
  draft.value.members[2].address = "192.0.2.44";
  await nextTick();
  assert.equal(review.accepted.value, result);
  removed.value.clear();
  assert.equal(review.accepted.value, null);
  const restored = review.run();
  assert.equal(requests[1].body.members.length, 3);
  requests[1].resolve(result);
  await restored;
  assert.equal(review.accepted.value, null);
  assert.match(review.error.value, /预检凭据/);
});

test("iBGP commit evidence requires exactly the reviewed domain and all edited endpoint sessions", () => {
  const preview = candidate();
  const inventory = { ibgpDomains: [preview.domain], sessions: [...preview.sessions].reverse() };
  assert.equal(matchesCommittedReview(preview, inventory), true);
  assert.equal(matchesCommittedReview(preview, { ...inventory, sessions: [...inventory.sessions, { id: "ebgp" }] }), true);
  for (const mutate of [
    item => { delete item.sessions; }, item => { item.sessions.pop(); },
    item => { item.sessions.push(item.sessions[0]); },
    item => { item.sessions.push({ ...item.sessions[0], id: "unexpected" }); },
    item => { item.sessions[0].managedBy.domainId = "other"; },
    item => { item.sessions[0].protocolName = "stale"; }, item => { item.sessions[1].localPort = 2179; },
    item => { item.ibgpDomains[0].members.pop(); }, item => { item.ibgpDomains.length = 0; },
  ]) {
    const edited = structuredClone(inventory);
    mutate(edited);
    assert.equal(matchesCommittedReview(preview, edited), false);
  }
});
