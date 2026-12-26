import test from 'node:test';
import assert from 'node:assert/strict';
import { setupResourceApi } from './helpers/resource-api.js';
const candidate = () => ({ id: 'core', name: 'Core', asn: 64512, members: [{ nodeId: 'one', address: '192.0.2.1' }, { nodeId: 'two', address: '192.0.2.2' }], adjacencies: [{ id: 'pair', leftNodeId: 'one', rightNodeId: 'two', leftSessionId: 'left', rightSessionId: 'right', enabled: true }], layout: {} });
const accepted = p => ({ ...p.domain, sessionUpdates: p.sessions, inventoryRevision: p.inventoryRevision, mode: 'apply', previewId: p.previewId, candidateHash: p.candidateHash });
async function preview(h, body) { const r = await h.request('POST', '/api/ibgp-domains/preview', body); assert.equal(r.statusCode, 200, r.body); return r.json(); }
test('iBGP HTTP preview is readonly; reviewed dual-end edits, scope cleanup, disable/enable, layout and deletion complete', async t => {
 const h = await setupResourceApi(t), before = await h.store.read();
 const list = await h.request('GET', '/api/ibgp-domains'); assert.equal(typeof list.json().inventoryRevision, 'number');
 const p = await preview(h, candidate()); assert.ok(p.valid); assert.equal(p.configs.length, 2); assert.equal(p.sides.length, 2); assert.ok(p.previewId);
 assert.deepEqual(await h.store.read(), before); assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
 const created = await h.request('POST', '/api/ibgp-domains', accepted(p)); assert.equal(created.statusCode, 201, created.body);
 p.sessions[0].localPort = 1179; p.sessions[1].localPort = 2179;
 p.sessions[0].channels.ipv4.importPolicy.formAction = 'none'; p.sessions[1].channels.ipv6.exportPolicy.formAction = 'all';
 p.sessions[0].bgp.rrClient = true; p.sessions[0].bgp.rrClusterId = '192.0.2.254';
 const edit = await preview(h, { ...p.domain, sessionUpdates: p.sessions });
 assert.match(edit.configs.find(c => c.nodeId === 'one').config, /local 192\.0\.2\.1 port 1179 as 64512/);
 assert.match(edit.configs.find(c => c.nodeId === 'one').config, /neighbor 192\.0\.2\.2 port 2179 as 64512/);
 assert.equal((await h.request('PUT', '/api/ibgp-domains/core', accepted(edit))).statusCode, 200);
 let saved = await h.store.read(); assert.equal(saved.sessions.find(s => s.id === 'left').bgp.rrClient, true);
 assert.equal(saved.sessions.find(s => s.id === 'right').channels.ipv6.exportPolicy.formAction, 'all');
 const stopped = await preview(h, { ...edit.domain, adjacencies: edit.domain.adjacencies.map(a => ({ ...a, enabled: false })) });
 assert.equal((await h.request('PUT', '/api/ibgp-domains/core', accepted(stopped))).statusCode, 200);
 assert.ok((await h.store.read()).sessions.every(s => !s.enabled));
 const enabled = await preview(h, { ...stopped.domain, adjacencies: stopped.domain.adjacencies.map(a => ({ ...a, enabled: true })) });
 assert.equal((await h.request('PUT', '/api/ibgp-domains/core', accepted(enabled))).statusCode, 200);
 const removed = await preview(h, { ...enabled.domain, members: [enabled.domain.members[0]], adjacencies: [] });
 assert.equal(removed.configs.length, 2); assert.match(removed.configs.find(c => c.nodeId === 'two').diff, /- protocol bgp/);
 h.calls.length = 0; assert.equal((await h.request('PUT', '/api/ibgp-domains/core', accepted(removed))).statusCode, 200);
 assert.ok(h.calls.some(c => c.nodeId === 'two' && c.method === 'bird.apply'));
 h.calls.length = 0; assert.equal((await h.request('PATCH', '/api/ibgp-domains/core/layout', { layout: { one: { x: 50, y: 60 } } })).statusCode, 200);
 assert.equal(h.calls.length, 0);
 assert.equal((await h.request('DELETE', '/api/ibgp-domains/core', { inventoryRevision: p.inventoryRevision })).json().code, 'STATE_CONFLICT');
 assert.equal((await h.request('DELETE', '/api/ibgp-domains/core')).statusCode, 200);
 assert.equal(h.calls.length, 0, 'deleting a domain without adjacencies never contacts its former members');
 saved = await h.store.read(); assert.equal(saved.ibgpDomains.length, 0); assert.equal(saved.sessions.length, 0); assert.equal(saved.peers.length, 0);
 const empty = await preview(h, { ...candidate(), id: '', members: [], adjacencies: [] }); assert.ok(empty.valid); assert.ok(empty.domain.id);
 assert.equal((await h.request('POST', '/api/ibgp-domains', accepted(empty))).statusCode, 201);
});
test('iBGP reviewed candidates reject tamper/CAS and restore new masked secrets without leaking them', async t => {
 const h = await setupResourceApi(t);
 const first = await preview(h, candidate());
 first.sessions[0].bgp.authentication = 'md5'; first.sessions[0].bgp.password = 'isolated-secret';
 const p = await preview(h, { ...first.domain, sessionUpdates: first.sessions });
 assert.equal(p.sessions[0].bgp.password, '********'); assert.doesNotMatch(JSON.stringify(p), /isolated-secret/);
 assert.equal((await h.request('POST', '/api/ibgp-domains', { ...accepted(p), asn: 64513 })).json().code, 'IBGP_PREVIEW_STALE');
 assert.equal((await h.request('POST', '/api/ibgp-domains', { ...candidate(), mode: 'apply' })).json().code, 'IBGP_PREVIEW_STALE');
 assert.equal((await h.request('POST', '/api/ibgp-domains', { ...accepted(p), candidateHash: 'wrong' })).json().code, 'IBGP_PREVIEW_STALE');
 const applied = await h.request('POST', '/api/ibgp-domains', accepted(p)); assert.equal(applied.statusCode, 201, applied.body);
 assert.equal((await h.store.read()).sessions.find(s => s.id === 'left').bgp.password, 'isolated-secret');
 assert.equal((await h.request('PUT', '/api/ibgp-domains/core', accepted(p))).json().code, 'STATE_CONFLICT');
});
test('iBGP full include preflight isolates node errors, failed apply rolls back and keeps inventory; retry releases lock', async t => {
 const h = await setupResourceApi(t);
 await h.store.mutate(s => s.defines.push({ id: 'irr', name: 'IRR_CORE', label: 'IRR', type: 'cidr4', nodeIds: null, enabled: true, entries: ['203.0.113.0/24'], entrySource: { kind: 'irr-as-set', asSet: 'AS-LAB', server: 'rr.example', databases: [], refreshIntervalSeconds: 900, prefixLimit: 100, allowMoreSpecific: false }, sync: { status: 'ready', contentHash: 'test', lastAttemptAt: null, lastSuccessAt: null, nextRefreshAt: null, error: null } }));
 h.failures.set('one:bird.stage', 'node offline');
 const invalid = await preview(h, candidate()); assert.equal(invalid.valid, false);
 assert.equal(invalid.configs.find(c => c.nodeId === 'one').validation.ok, false); assert.equal(invalid.configs.find(c => c.nodeId === 'two').validation.ok, true);
 assert.ok(h.calls.filter(c => c.method === 'bird.stage').every(c => c.params.resources.some(r => r.content.includes('IRR_CORE'))));
 assert.equal((await h.request('POST', '/api/ibgp-domains', accepted(invalid))).json().code, 'IBGP_PREVIEW_STALE');
 h.failures.clear(); const p = await preview(h, candidate()); const before = await h.store.read();
 h.failures.set('two:bird.apply', 'reload failed');
 const failed = await h.request('POST', '/api/ibgp-domains', accepted(p)); assert.equal(failed.statusCode, 502); assert.ok(h.calls.some(c => c.method === 'bird.rollback')); assert.deepEqual(await h.store.read(), before);
 h.failures.clear(); assert.equal((await h.request('POST', '/api/ibgp-domains', accepted(p))).statusCode, 201);
});

test('iBGP preview does not hold the global deployment lock while a node is slow', async t => {
 const h = await setupResourceApi(t);
 const entered = Promise.withResolvers(), gate = Promise.withResolvers();
 h.failures.set('one:bird.stage', async () => { entered.resolve(); await gate.promise; return 'node slow'; });
 const pending = preview(h, candidate());
 await entered.promise;
 try {
   assert.equal(h.coordinator.locked, false);
   assert.equal(await h.lock(() => 42), 42);
   await assert.rejects(h.coordinator.withRuntimeLock('one', () => 1), { status: 409 });
 } finally {
   gate.resolve();
 }
 const result = await pending;
 assert.equal(result.valid, false);
 assert.equal(await h.coordinator.withRuntimeLock('one', () => 1), 1);
});

test('iBGP deployment reports timeout phase and code without losing the failed node result', async t => {
 const h = await setupResourceApi(t);
 const p = await preview(h, candidate());
 h.failures.set('two:bird.apply', () => {
   return 'Agent 任务超时';
 });
 const failed = await h.request('POST', '/api/ibgp-domains', accepted(p));
 assert.equal(failed.statusCode, 502);
 const report = failed.json().deployment;
 assert.equal(report.applied, false);
 assert.equal(report.nodeResults.find(item => item.nodeId === 'two').phase, 'rollback');
 assert.match(report.nodeResults.find(item => item.nodeId === 'two').error, /超时/);
});

test('iBGP deployment preserves explicit Agent timeout code in the node report', async t => {
 const h = await setupResourceApi(t);
 const p = await preview(h, candidate());
 h.failures.set('two:bird.apply', () => ({ ok: false, stdout: '', stderr: '无应答', code: 'AGENT_TIMEOUT' }));
 const failed = await h.request('POST', '/api/ibgp-domains', accepted(p));
 assert.equal(failed.statusCode, 502);
 const report = failed.json().deployment;
 assert.equal(report.nodeResults.find(item => item.nodeId === 'two').code, 'AGENT_TIMEOUT');
});

test('iBGP preview only stages nodes whose complete config changed', async t => {
 const h = await setupResourceApi(t);
 const first = await preview(h, candidate());
 assert.equal(first.configs.every(item => item.checked === true), true);
 assert.equal((await h.request('POST', '/api/ibgp-domains', accepted(first))).statusCode, 201);
 h.calls.length = 0;
 const changed = await preview(h, { ...first.domain, sessionUpdates: first.sessions.map((session, index) => index === 0 ? { ...session, protocolName: 'left_changed' } : session) });
 assert.deepEqual(changed.affectedNodeIds, ['one']);
 assert.deepEqual(changed.unchangedNodeIds, ['two']);
 assert.deepEqual(changed.configs.map(item => item.nodeId), ['one']);
 assert.equal(changed.configs[0].checked, true);
 assert.equal(h.calls.filter(call => call.method === 'bird.stage').length, 1);
 assert.equal(h.calls.find(call => call.method === 'bird.stage').nodeId, 'one');
});

test('iBGP applies only nodes whose generated config changed', async t => {
 const h = await setupResourceApi(t);
 await h.store.mutate((state) => {
  const seed = state.nodes[0];
  state.nodes.push(
   { ...seed, id: 'three', name: 'three', routerId: '192.0.2.3' },
   { ...seed, id: 'four', name: 'four', routerId: '192.0.2.4' },
  );
 });
 const fourNodeCandidate = {
  id: 'core', name: 'Core', asn: 64512,
  members: ['one', 'two', 'three', 'four'].map((nodeId, index) => ({ nodeId, address: `192.0.2.${index + 1}` })),
  adjacencies: [
   { id: 'pair_a', leftNodeId: 'one', rightNodeId: 'two', leftSessionId: 'left_a', rightSessionId: 'right_a', enabled: true },
   { id: 'pair_b', leftNodeId: 'three', rightNodeId: 'four', leftSessionId: 'left_b', rightSessionId: 'right_b', enabled: true },
  ], layout: {},
 };
 const first = await preview(h, fourNodeCandidate);
 assert.deepEqual([...first.affectedNodeIds].sort(), ['four', 'one', 'three', 'two']);
 assert.deepEqual(first.unchangedNodeIds, []);
 assert.deepEqual(first.configs.map(item => item.nodeId).sort(), ['four', 'one', 'three', 'two']);
 assert.equal((await h.request('POST', '/api/ibgp-domains', accepted(first))).statusCode, 201);

 const changedSessions = first.sessions.map((session, index) => index === 0 ? { ...session, localPort: 1179 } : session);
 const changed = await preview(h, { ...first.domain, sessionUpdates: changedSessions });
 assert.deepEqual([...changed.affectedNodeIds].sort(), ['one', 'two']);
 assert.deepEqual(changed.unchangedNodeIds.sort(), ['four', 'three']);
 assert.deepEqual(changed.configs.map(item => item.nodeId).sort(), ['one', 'two']);
 assert.ok(changed.configs.every(item => item.checked));

 h.calls.length = 0;
 const applied = await h.request('PUT', '/api/ibgp-domains/core', accepted(changed));
 assert.equal(applied.statusCode, 200, applied.body);
 assert.deepEqual([...applied.json().deployment.nodeIds].sort(), ['one', 'two']);
 assert.deepEqual([...new Set(h.calls.map(call => call.nodeId))].sort(), ['one', 'two']);
});

test("partial iBGP layout writes merge during deployment without invalidating a reviewed candidate", async t => {
  const h = await setupResourceApi(t);
  const original = candidate();
  original.layout = { one: { x: 9, y: 19, locked: false } };
  const initial = await preview(h, original);
  const created = await h.request("POST", "/api/ibgp-domains", accepted(initial));
  assert.equal(created.statusCode, 201);
  const before = await h.store.read();
  const reviewed = await preview(h, { ...initial.domain, adjacencies: initial.domain.adjacencies.map(pair => ({ ...pair, enabled: false })) });
  const patch = async (id, x, y) => {
    const r = await h.request("PATCH", "/api/ibgp-domains/core/layout", { layout: { [id]: { x, y } } });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().inventoryRevision, reviewed.inventoryRevision);
    return r.json().domain;
  };
  h.calls.length = 0;
  assert.deepEqual((await patch("two", 16, 44)).layout.one, original.layout.one);
  assert.deepEqual(await h.store.read(), before);
  assert.equal(h.calls.length, 0);
  h.failures.set("one:bird.apply", async () => {
    const current = await patch("one", 21, 48);
    assert.equal(current.layout.two.y, 44);
  });
  const saved = await h.request("PUT", "/api/ibgp-domains/core", accepted(reviewed));
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().domain.layout.one.x, 21);
  assert.equal(saved.json().domain.layout.two.y, 44);
  assert.equal(h.calls.filter(call => call.method === "bird.apply").length, 2);
  const listed = (await h.request("GET", "/api/ibgp-domains")).json();
  assert.deepEqual(listed.domains[0].layout, saved.json().domain.layout);
  assert.equal(listed.inventoryRevision, reviewed.inventoryRevision + 1);
  const invalid = await h.request("PATCH", "/api/ibgp-domains/core/layout", { layout: { unknown: { x: 0, y: 1 } } });
  assert.equal(invalid.statusCode, 400);
  h.failures.clear();
  assert.equal((await h.request("DELETE", "/api/ibgp-domains/core")).statusCode, 200);
  assert.deepEqual(await h.store.readTopologyLayouts("ibgp"), {});
});

test("iBGP reconciles a lost apply response against both reviewed endpoints before masking passwords", async t => {
  const h = await setupResourceApi(t);
  const initial = await preview(h, { ...candidate(), id: "" });
  const request = { ...initial.domain, sessionUpdates: initial.sessions };
  request.sessionUpdates[0].bgp.authentication = "md5";
  request.sessionUpdates[0].bgp.password = "original-saved-key";
  const p = await preview(h, request);
  const compare = async (id = p.previewId) => (await h.request("GET", `/api/ibgp-domains?previewId=${id}`)).json();
  assert.equal((await compare()).matchesPreview, false);
  assert.equal((await h.request("POST", "/api/ibgp-domains", accepted(p))).statusCode, 201);
  const current = await compare();
  assert.equal(current.matchesPreview, true);
  assert.doesNotMatch(JSON.stringify(current), /original-saved-key/);
  await h.request("PATCH", `/api/ibgp-domains/${p.domain.id}/layout`, { layout: { one: { x: 123, y: 321 } } });
  assert.equal((await compare()).matchesPreview, true);
  assert.equal((await compare("expired")).matchesPreview, null);
  const second = { ...p.domain, sessionUpdates: p.sessions };
  second.sessionUpdates[0].bgp.password = "later-saved-key";
  const replacement = await preview(h, second);
  const changed = await h.request("PUT", `/api/ibgp-domains/${p.domain.id}`, accepted(replacement));
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal((await compare()).matchesPreview, false);
  assert.equal((await compare(replacement.previewId)).matchesPreview, true);
});

test("malformed iBGP adjacency input produces a request error before node preflight", async t => {
  const h = await setupResourceApi(t);
  for (const value of [null, [], 0, "pair"]) {
    const response = await h.request("POST", "/api/ibgp-domains/preview", { ...candidate(), adjacencies: [value] });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /邻接 1 必须是对象/);
  }
  assert.equal(h.calls.length, 0);
});

test("iBGP keeps interleaved domains in place when editing only one side of an earlier pair", async t => {
  const h = await setupResourceApi(t);
  await h.store.mutate(draft => {
    draft.nodes.push({ ...draft.nodes[0], id: "three", name: "three", routerId: "192.0.2.3" });
  });
  const first = await preview(h, candidate());
  const create = async item => {
    const created = await h.request("POST", "/api/ibgp-domains", accepted(item));
    assert.equal(created.statusCode, 201, created.body);
  };
  await create(first);
  await create(await preview(h, {
    ...candidate(), id: "later", name: "Later",
    members: [candidate().members[0], { nodeId: "three", address: "192.0.2.3" }],
    adjacencies: [{ id: "later_pair", leftNodeId: "one", rightNodeId: "three" }],
  }));
  const before = await h.store.read();
  h.calls.length = 0;
  h.failures.set("one:bird.stage", "offline");
  const p = await preview(h, { ...first.domain, sessionUpdates: [{ id: "right", protocolName: "new_right" }] });
  assert.deepEqual(p.affectedNodeIds, ["two"]);
  const changed = await h.request("PUT", "/api/ibgp-domains/core", accepted(p));
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(changed.json().deployment.nodeIds, ["two"]);
  assert.ok(h.calls.every(call => call.nodeId === "two"));
  const after = await h.store.read();
  for (const key of ["ibgpDomains", "peers", "sessions"]) {
    assert.deepEqual(after[key].map(item => item.id), before[key].map(item => item.id));
  }
});

test("reversing an iBGP adjacency without explicit session IDs preserves endpoint settings and review", async t => {
  const h = await setupResourceApi(t);
  const first = await preview(h, { ...candidate(), sessionUpdates: [
    { id: "left", localPort: 1179 }, { id: "right", localPort: 2179 },
  ] });
  assert.equal((await h.request("POST", "/api/ibgp-domains", accepted(first))).statusCode, 201);
  h.calls.length = 0;
  const reversed = await preview(h, {
    ...first.domain, adjacencies: [{ leftNodeId: "two", rightNodeId: "one" }],
  });
  assert.equal(reversed.domain.adjacencies[0].leftSessionId, "right");
  assert.equal(reversed.domain.adjacencies[0].rightSessionId, "left");
  assert.deepEqual(reversed.affectedNodeIds, []);
  assert.deepEqual(reversed.unchangedNodeIds.sort(), ["one", "two"]);
  const applied = await h.request("PUT", "/api/ibgp-domains/core", accepted(reversed));
  assert.equal(applied.statusCode, 200, applied.body);
  const state = await h.store.read();
  assert.deepEqual(state.sessions.map(s => [s.nodeId, s.localPort]), [["one", 1179], ["two", 2179]]);
  const check = await h.request("GET", `/api/ibgp-domains?previewId=${reversed.previewId}`);
  assert.equal(check.json().matchesPreview, true);
  assert.equal(h.calls.length, 0);
});

test("explicit iBGP session IDs cannot transfer settings to the opposite endpoint", async t => {
  const h = await setupResourceApi(t);
  const first = await preview(h, candidate());
  assert.equal((await h.request("POST", "/api/ibgp-domains", accepted(first))).statusCode, 201);
  const before = await h.store.read();
  h.calls.length = 0;
  const response = await h.request("POST", "/api/ibgp-domains/preview", {
    ...first.domain,
    adjacencies: [{ ...first.domain.adjacencies[0], leftNodeId: "two", rightNodeId: "one" }],
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /会话 .*已属于其他节点或邻接/);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(await h.store.read(), before);
});

test("iBGP raw credentials stay bound to the correct reviewed side across order changes", async t => {
 const h = await setupResourceApi(t);
 const first = await preview(h, candidate());
 for (const session of first.sessions) session.bgp.raw = 'password "sample-' + session.nodeId + '";';
 const p = await preview(h, { ...first.domain, sessionUpdates: first.sessions });
 assert.doesNotMatch(JSON.stringify(p), /sample-/);
 const applied = await h.request("POST", "/api/ibgp-domains", { ...accepted(p), sessionUpdates: [...p.sessions].reverse() });
 assert.equal(applied.statusCode, 201);
 assert.doesNotMatch(applied.body, /sample-/);
 const edited = await preview(h, { ...p.domain, sessionUpdates: [...p.sessions].reverse() });
 assert.doesNotMatch(JSON.stringify(edited), /sample-/);
 for (const session of (await h.store.read()).sessions) assert.equal(session.bgp.raw, 'password "sample-' + session.nodeId + '";');
});
