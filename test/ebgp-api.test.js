import test from 'node:test';
import assert from 'node:assert/strict';
import { setupResourceApi } from './helpers/resource-api.js';

async function setup(t) {
 const h = await setupResourceApi(t);
 const peer = (await h.service.createPeer('one', { name: 'Lab peer', address: '192.0.2.2', asn: 64513 })).payload.peer;
 return { ...h, peer };
}
const candidate = peer => ({ nodeId: 'one', peerId: peer.id, protocolName: 'api_ebgp', localAddress: '192.0.2.1', localAsn: 64512, localPort: 179 });
const accepted = p => ({ ...p.session, mode: 'apply', inventoryRevision: p.inventoryRevision, previewId: p.previewId, candidateHash: p.candidateHash });
test('eBGP real HTTP readonly preview → reviewed apply → independent dual channels → stop → delete', async t => {
 const h = await setup(t), before = await h.store.read(); h.calls.length = 0;
 assert.equal((await h.app.inject({ method: 'GET', url: `/api/sessions/editor-context?nodeId=one&peerId=${h.peer.id}` })).statusCode, 401);
 const context = (await h.request('GET', `/api/sessions/editor-context?nodeId=one&peerId=${h.peer.id}`)).json();
 assert.equal(context.session, null); assert.equal(typeof context.inventoryRevision, 'number');
 const response = await h.request('POST', '/api/sessions/preview', { ...candidate(h.peer), inventoryRevision: context.inventoryRevision });
 assert.equal(response.statusCode, 200, response.body); const p = response.json();
 assert.ok(p.valid); assert.match(p.diff, /\+ protocol bgp api_ebgp/); assert.equal(p.sessionConfig.includes('protocol bgp api_ebgp'), true);
 assert.deepEqual(await h.store.read(), before); assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
 const applied = await h.request('POST', '/api/sessions/apply', accepted(p));
 assert.equal(applied.statusCode, 202, applied.body);
 assert.equal(applied.json().session.id, p.session.id); assert.equal(applied.json().config, p.config);
 assert.equal(h.calls.filter(c => c.method === 'bird.stage').at(-1).params.config, p.config);
 const saved = applied.json().session;
 saved.channels.ipv4.importPolicy.formAction = 'none'; saved.channels.ipv6.exportPolicy.formAction = 'all';
 const edited = (await h.request('POST', '/api/sessions/preview', saved)).json(); assert.ok(edited.valid);
 assert.equal((await h.request('POST', '/api/sessions/apply', accepted(edited))).statusCode, 202);
 const stored = (await h.store.read()).sessions[0]; assert.equal(stored.channels.ipv4.importPolicy.formAction, 'none'); assert.equal(stored.channels.ipv6.exportPolicy.formAction, 'all');
 const stopped = (await h.request('POST', '/api/sessions/preview', { ...stored, enabled: false })).json();
 assert.equal((await h.request('POST', '/api/sessions/apply', accepted(stopped))).statusCode, 200);
 const current = await h.store.read();
 assert.equal((await h.request('DELETE', `/api/sessions/${saved.id}`, { inventoryRevision: context.inventoryRevision })).statusCode, 409);
 assert.equal((await h.request('DELETE', `/api/sessions/${saved.id}`, { inventoryRevision: h.store.revisionOf(current) })).statusCode, 200);
 assert.equal((await h.store.read()).sessions.length, 0);
});
test('eBGP rejects stale/tampered/absent reviewed tokens and restores newly typed redacted secrets', async t => {
 const h = await setup(t);
 const p = (await h.request('POST', '/api/sessions/preview', { ...candidate(h.peer), bgp: { authentication: 'md5', password: 'lab-only-secret' } })).json();
 assert.equal(p.session.bgp.password, '********'); assert.doesNotMatch(JSON.stringify(p), /lab-only-secret/);
 assert.equal((await h.request('POST', '/api/sessions/apply', { ...accepted(p), localAsn: 64514 })).json().code, 'SESSION_PREVIEW_STALE');
 assert.equal((await h.request('POST', '/api/sessions/apply', { ...accepted(p), candidateHash: 'wrong' })).json().code, 'SESSION_PREVIEW_STALE');
 assert.equal((await h.request('POST', '/api/sessions/apply', { ...candidate(h.peer), mode: 'apply' })).json().code, 'SESSION_PREVIEW_STALE');
 const applied = await h.request('POST', '/api/sessions/apply', accepted(p)); assert.equal(applied.statusCode, 202, applied.body);
 assert.equal((await h.store.read()).sessions[0].bgp.password, 'lab-only-secret');
 assert.equal((await h.request('POST', '/api/sessions/apply', accepted(p))).json().code, 'STATE_CONFLICT');
 const before = await h.store.read(); h.calls.length = 0;
 assert.equal((await h.request('POST', '/api/sessions/preview', { ...candidate(h.peer), inventoryRevision: p.inventoryRevision })).json().code, 'STATE_CONFLICT');
 assert.deepEqual(await h.store.read(), before); assert.equal(h.calls.length, 0);
});
test('eBGP preflights full IRR include bundle, retains state on validation/apply failure, rolls back and releases lock', async t => {
 const h = await setup(t);
 await h.store.mutate(s => {
  s.defines.push({ id: 'irr', name: 'IRR_V4', label: 'IRR', type: 'cidr4', nodeIds: ['one'], enabled: true, entries: ['203.0.113.0/24'], entrySource: { kind: 'irr-as-set', asSet: 'AS-LAB', server: 'rr.example', databases: [], refreshIntervalSeconds: 900, prefixLimit: 100, allowMoreSpecific: false }, sync: { status: 'ready', contentHash: 'test', lastAttemptAt: null, lastSuccessAt: null, nextRefreshAt: null, error: null } });
 });
 const p = (await h.request('POST', '/api/sessions/preview', candidate(h.peer))).json(); assert.ok(p.valid);
 const stage = h.calls.filter(c => c.method === 'bird.stage').at(-1); assert.ok(stage.params.resources.length); assert.match(stage.params.resources[0].content, /define IRR_V4/);
 const before = await h.store.read(); h.failures.set('one:bird.stage', 'native preflight rejected');
 const invalid = await h.request('POST', '/api/sessions/apply', accepted(p)); assert.equal(invalid.statusCode, 422); assert.deepEqual(await h.store.read(), before);
 h.failures.clear(); h.failures.set('one:bird.apply', 'reload failed');
 const failed = await h.request('POST', '/api/sessions/apply', accepted(p)); assert.equal(failed.statusCode, 500); assert.ok(h.calls.some(c => c.method === 'bird.rollback')); assert.deepEqual(await h.store.read(), before);
 const [preflight, apply, rollback] = h.calls.slice(-3);
 assert.deepEqual([preflight.method, apply.method, rollback.method], ['bird.stage', 'bird.apply', 'bird.rollback']);
 assert.ok(preflight.params.deploymentId);
 assert.deepEqual(apply.params, preflight.params);
 assert.deepEqual(rollback.params, preflight.params);
 assert.equal(invalid.json().inventory, undefined);
 h.failures.clear(); assert.equal((await h.request('POST', '/api/sessions/apply', accepted(p))).statusCode, 202);
 const id = (await h.store.read()).sessions[0].id;
 h.calls.length = 0; assert.equal((await h.request('DELETE', `/api/sessions/${id}`)).statusCode, 200); assert.ok(h.calls.find(c => c.method === 'bird.stage').params.resources.length);
 assert.deepEqual(h.calls.find(c => c.method === 'bird.apply').params, h.calls.find(c => c.method === 'bird.stage').params);
});

test('eBGP releases node ownership on cancellation and rejects snapshots changed during preflight', async t => {
 const h = await setup(t);
 const entered = Promise.withResolvers(), gate = Promise.withResolvers();
 h.failures.set('one:bird.stage', async () => { entered.resolve(); await gate.promise; });
 const pending = h.request('POST', '/api/sessions/preview', candidate(h.peer));
 await entered.promise;
 try {
  assert.equal(h.coordinator.locked, false);
  const other = await h.service.createPeer('two', { name: 'Other', address: '192.0.2.12', asn: 64514 });
  assert.equal(other.status, 201);
  await assert.rejects(h.coordinator.withRuntimeLock('one', () => 1), { code: 'TASK_BUSY' });
 } finally {
  gate.resolve();
 }
 const stale = await pending;
 assert.equal(stale.statusCode, 409);
 assert.equal(stale.json().code, 'STATE_CONFLICT');
 assert.equal(stale.json().previewId, undefined);
 const controller = new AbortController();
 h.failures.set('one:bird.stage', async (_params, { signal }) => {
  assert.equal(signal, controller.signal);
  controller.abort();
  return { ok: false, stdout: '', stderr: 'cancelled', code: 'TASK_CANCELLED' };
 });
 await assert.rejects(h.service.previewSession(candidate(h.peer), controller.signal), { name: 'AbortError' });
 assert.equal(await h.coordinator.withRuntimeLock('one', () => 1), 1);
});

test("lost eBGP responses reconcile against the saved secret even when runtime is offline", async t => {
 const h = await setup(t);
 const preview = async password => (await h.request("POST", "/api/sessions/preview", {
  ...candidate(h.peer), bgp: { authentication: "md5", password },
 })).json();
 const check = async previewId => (await h.request("GET",
  `/api/sessions/editor-context?nodeId=one&peerId=${h.peer.id}&previewId=${previewId}`)).json();
 const first = await preview("first-password");
 assert.equal((await check(first.previewId)).matchesPreview, false);
 assert.equal((await h.request("POST", "/api/sessions/apply", accepted(first))).statusCode, 202);
 const second = await preview("second-password");
 assert.deepEqual(second.session, first.session);
 assert.equal((await check(second.previewId)).matchesPreview, false);
 assert.equal((await h.request("POST", "/api/sessions/apply", accepted(second))).statusCode, 202);
 h.calls.length = 0;
 h.failures.set("one:bird.inspect", "offline");
 const saved = await check(second.previewId);
 assert.equal(saved.matchesPreview, true);
 assert.equal((await check(first.previewId)).matchesPreview, false);
 assert.equal((await check("missing")).matchesPreview, null);
 assert.doesNotMatch(JSON.stringify(saved), /first-password|second-password/);
 assert.deepEqual(h.calls, []);
});

test("eBGP legacy edits preserve saved raw credentials and reject changed or unrelated masked source", async t => {
 const h = await setup(t);
 const raw = 'password /* active */ "fixture-old";';
 const input = { ...candidate(h.peer), bgp: { raw } };
 const initial = await h.request('POST', '/api/sessions/apply', input);
 assert.equal(initial.statusCode, 202);
 const loaded = await h.request("GET", "/api/sessions/editor-context?nodeId=one&peerId=" + h.peer.id);
 const { session } = loaded.json();
 assert.doesNotMatch(loaded.body + initial.body, /fixture-/);
 assert.equal(session.bgp.raw, 'password /* active */ "********";');
 h.calls.length = 0;
 const updated = await h.request('POST', '/api/sessions/apply', { ...session, localPort: 1179 });
 assert.equal(updated.statusCode, 202);
 assert.doesNotMatch(updated.body, /fixture-/);
 assert.equal((await h.store.read()).sessions[0].bgp.raw, raw);
 assert.match(h.calls.find(call => call.method === "bird.stage").params.config, /fixture-old/);
 h.calls.length = 0;
 for (const payload of [
   { ...session, id: "other" },
   { ...session, bgp: { raw: session.bgp.raw + "\npassive on;" } },
   { ...session, bgp: { raw: "secret '********';" } },
   { ...session, bgp: { bfdOptions: session.bgp.raw } },
   { ...session, channels: { ipv4: { raw: session.bgp.raw } } },
 ]) {
   const response = await h.request('POST', '/api/sessions/preview', payload);
   assert.equal(response.statusCode, 400);
   assert.equal(response.json().code, 'CREDENTIAL_SOURCE_MISSING');
   assert.doesNotMatch(response.body, /fixture-/);
 }
 assert.equal(h.calls.length, 0);
});

test("eBGP reviewed creation restores only matching preview credentials, including BFD and channel sources", async t => {
 const h = await setup(t);
 const raw = 'password\n  # key material\n  "fixture-new";';
 const input = { ...candidate(h.peer), bgp: { raw, bfd: "custom", bfdOptions: '# secret "fixture-bfd"\ninterval 100 ms;' },
   channels: { ipv4: { enabled: true, raw: '# password "fixture-v4"',
     importPolicy: { mode: "custom", inlineFilterSource: '# password "fixture-filter"\naccept;' } } } };
 const previewed = await h.request('POST', '/api/sessions/preview', input);
 assert.equal(previewed.statusCode, 200);
 assert.doesNotMatch(previewed.body, /fixture-/);
 const preview = previewed.json();
 assert.equal(preview.session.bgp.raw, raw.replace('fixture-new', '********'));
 h.calls.length = 0;
 for (const url of ['/api/sessions/preview', '/api/sessions/apply']) {
   const failed = await h.request('POST', url, preview.session);
   assert.equal(failed.statusCode, 400);
   assert.equal(failed.json().code, 'CREDENTIAL_SOURCE_MISSING');
 }
 const changed = await h.request('POST', '/api/sessions/apply', { ...accepted(preview), localPort: 1179 });
 assert.equal(changed.json().code, 'SESSION_PREVIEW_STALE');
 assert.equal(h.calls.length, 0);
 const applied = await h.request('POST', '/api/sessions/apply', accepted(preview));
 assert.equal(applied.statusCode, 202);
 assert.doesNotMatch(applied.body, /fixture-/);
 const saved = (await h.store.read()).sessions[0];
 assert.equal(saved.bgp.raw, raw);
 assert.equal(saved.bgp.bfdOptions, input.bgp.bfdOptions);
 assert.equal(saved.channels.ipv4.raw, input.channels.ipv4.raw);
 assert.equal(saved.channels.ipv4.importPolicy.inlineFilterSource, input.channels.ipv4.importPolicy.inlineFilterSource);
 const staged = h.calls.find(call => call.method === "bird.stage").params.config;
 assert.match(staged, /fixture-new/);
 assert.doesNotMatch(staged, /\*{8}/);
 const receipt = await h.request("GET", "/api/sessions/editor-context?nodeId=one&peerId=" + h.peer.id + "&previewId=" + preview.previewId);
 assert.equal(receipt.json().matchesPreview, true);
 assert.doesNotMatch(receipt.body, /fixture-/);
});

test("masked credentials cannot enter a new eBGP session through coerced arrays or nested AO keys", async t => {
 const h = await setup(t);
 h.calls.length = 0;
 for (const bgp of [
   { raw: ['password "********";'] },
   { password: ['********'] },
   { password: ' ******** ' },
   { authentication: "ao", aoKeys: 'key { id 1; secret "********"; };' },
 ]) {
   const response = await h.request('POST', '/api/sessions/apply', { ...candidate(h.peer), bgp });
   assert.equal(response.statusCode, 400);
 }
 assert.equal(h.calls.length, 0);
 assert.equal((await h.store.read()).sessions.length, 0);
});
