import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryDatabase } from "../src/database.js";
import { InventoryStore } from "../src/store.js";
import { DeploymentService } from "../src/deployment-service.js";
import { createIrrResolver } from "../src/irr-as-set.js";
import { createResourceApplicationService } from "../src/resource-application-service.js";
import { mutationRoutes } from "../src/http/mutation-routes.js";
import { sessionRuntimeRoutes } from "../src/http/session-runtime-routes.js";
import { configureAgentBroker } from "../src/node-executor.js";
import { configBundleForNode, findNode } from "../src/inventory-domain.js";
import { validateInventory } from "../src/bird.js";
const node = id => ({ id, name: id, transport: "agent", routerId: id === "one" ? "192.0.2.1" : "192.0.2.2", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird.ctl" });
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
async function setup(t, resolveIrr = () => assert.fail("unexpected IRR lookup")) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-define-api-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const database = new MemoryDatabase();
  await database.createState("inventory", validateInventory({ nodes: [node("one"), node("two")] }));
  const store = new InventoryStore({ database, dataDir: root, nodesPath: path.join(root, "nodes.json"), legacySessionPath: path.join(root, "session.json") });
  await store.initialize();
  const calls = []; const failures = new Map();
  configureAgentBroker({ async dispatch(nodeId, method, params) {
    calls.push({ nodeId, method, params });
    if (failures.has(`${nodeId}:${method}`)) return { ok: false, stdout: "", stderr: failures.get(`${nodeId}:${method}`) };
    if (method === "bird.protocol") return { ok: true, stdout: "1002-api_static Static master4 up 00:00\n1006-  Channel ipv4\n    Table: master4\n    Routes: 1 imported, 0 exported", stderr: "" };
    if (method === "bird.routes") return { ok: true, stdout: `Table ${params.table}:\n198.51.100.0/24 blackhole [api_static 00:00] * (200)\n Type: static univ`, stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  } });
  t.after(() => configureAgentBroker(null));
  const lock = operation => database.withLock("define_test", operation);
  const deploymentService = new DeploymentService({ database, store, withDeploymentLock: lock, configForNode: configBundleForNode, emptyConfigForNode: () => ({ main: "", resources: [] }), findNode, validationError: (_config, diagnostic) => String(diagnostic), addEvent: () => {}, fail });
  await deploymentService.initialize();
  let sequence = 0;
  const service = createResourceApplicationService({ resolveIrr, store, deploymentService, nodeOnboarding: {}, sessions: {}, withDeploymentLock: lock, makeId: prefix => `${prefix}_${++sequence}`, addEvent: () => ({}), getEvents: () => [] });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error.status ?? 500).send({ error: error.message, code: error.code }));
  const options = { authStore: { isAuthenticated: async token => token === "test" }, secureCookieSetting: false };
  await app.register(mutationRoutes, { ...options, service, agentBroker: {} });
  await app.register(sessionRuntimeRoutes, { ...options, store });
  t.after(() => app.close());
  const request = (method, url, payload) => app.inject({ method, url, payload, headers: { cookie: "birdbox_session=test" } });
  // Cookie name follows the shared authentication contract.
  return { database, store, calls, failures, service, deploymentService, request, app, lock };
}
const define = (rest = {}) => ({ label: '业务前缀', name: 'CUSTOMER_V4', nodeIds: ['one'], type: 'cidr4', entries: ['198.51.100.0/24'], ...rest });
const previewBody = p => ({ ...p.resource, mode: 'apply', previewId: p.previewId, candidateHash: p.candidateHash, inventoryRevision: p.inventoryRevision });
test('Define invalid prefix input and address-family mismatch fail before staging or inventory writes', async t => {
 const h = await setup(t), before = await h.store.read();
 for (const entries of ['198.51.100.0/24{24,28}}', '198.51.100.0/24}', '[198.51.100.0/24', '2001:db8::/32']) {
  const response = await h.request('POST', '/api/defines/preview', define({ entries }));
  assert.equal(response.statusCode, 400, response.body);
 }
 assert.deepEqual(await h.store.read(), before);
 assert.equal(h.calls.length, 0);
 const preview = await h.request('POST', '/api/defines/preview', define({ entries: '198.51.100.0/24{24, 28}, 203.0.113.0/24+' }));
 assert.equal(preview.statusCode, 200, preview.body); assert.equal(preview.json().valid, true);
 assert.deepEqual(preview.json().resource.entries, ['198.51.100.0/24{24,28}', '203.0.113.0/24+']);
});
test('Define HTTP create → readonly preview → apply → edit → disable → delete, with identical candidate config', async t => {
 const h = await setup(t), before = await h.store.read();
 assert.equal((await h.app.inject({ method: 'POST', url: '/api/defines/preview', payload: define() })).statusCode, 401);
 const context = (await h.request('GET', '/api/defines/editor-context')).json(); assert.equal(typeof context.inventoryRevision, 'number');
 const response = await h.request('POST', '/api/defines/preview', { ...define(), inventoryRevision: context.inventoryRevision });
 assert.equal(response.statusCode, 200, response.body); const p = response.json(); assert.equal(p.valid, true); assert.equal(p.changes.addedCount, 1);
 assert.deepEqual(await h.store.read(), before); assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
 const created = await h.request('POST', '/api/defines', previewBody(p)); assert.equal(created.statusCode, 201, created.body);
 const id = created.json().resource.id; assert.equal(id, p.resource.id);
 assert.equal(h.calls.filter(c => c.method === 'bird.stage').at(-1).params.config, p.configs[0].config);
 const edited = (await h.request('POST', '/api/defines/preview', { id, entries: ['203.0.113.0/24'] })).json();
 assert.equal(edited.changes.addedCount, 1); assert.equal(edited.changes.removedCount, 1);
 assert.equal((await h.request('PUT', `/api/defines/${id}`, previewBody(edited))).statusCode, 200);
 const disabled = (await h.request('POST', '/api/defines/preview', { id, enabled: false })).json(); assert.equal(disabled.valid, true);
 assert.equal((await h.request('PUT', `/api/defines/${id}`, previewBody(disabled))).statusCode, 200);
 assert.equal((await h.request('DELETE', `/api/defines/${id}`)).statusCode, 200); assert.equal((await h.store.read()).defines.length, 0);
});
test('Define preview tokens reject changed candidates and revisions; explicit reload/preflight recovers', async t => {
 const h = await setup(t), p = (await h.service.previewDefine(define())).payload;
 await assert.rejects(() => h.service.createPolicy('defines', { ...previewBody(p), entries: ['203.0.113.0/24'] }), e => e.code === 'DEFINE_PREVIEW_STALE');
 await h.service.createPolicy('defines', define({ name: 'OTHER', type: 'expression', value: '150' })); h.calls.length = 0;
 await assert.rejects(() => h.service.createPolicy('defines', previewBody(p)), e => e.code === 'STATE_CONFLICT');
 assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
 const fresh = (await h.service.previewDefine(define())).payload;
 assert.equal((await h.service.createPolicy('defines', previewBody(fresh))).status, 201);
});
test('Define deleted in another editor exposes its latest revision and can be recovered as a new preflighted resource', async t => {
 const h = await setup(t);
 const original = (await h.service.createPolicy('defines', define())).payload.resource;
 const opened = (await h.request('GET', `/api/defines/editor-context?id=${original.id}`)).json();
 await h.service.deletePolicy('defines', original.id);
 h.calls.length = 0;
 const stale = await h.request('POST', '/api/defines/preview', { ...original, entries: ['203.0.113.0/24'], inventoryRevision: opened.inventoryRevision });
 assert.equal(stale.statusCode, 409); assert.equal(stale.json().code, 'STATE_CONFLICT');
 const before = await h.store.read();
 const response = await h.request('GET', `/api/defines/editor-context?id=${original.id}`);
 assert.equal(response.statusCode, 200, response.body);
 const latest = response.json();
 assert.equal(latest.resource, null); assert.deepEqual(latest.references, []);
 assert.ok(latest.inventoryRevision > opened.inventoryRevision);
 assert.deepEqual(await h.store.read(), before); assert.equal(h.calls.length, 0);
 const { id: _removedId, ...draft } = original;
 const preview = await h.request('POST', '/api/defines/preview', { ...draft, entries: ['203.0.113.0/24'], inventoryRevision: latest.inventoryRevision });
 assert.equal(preview.statusCode, 200, preview.body); const candidate = preview.json();
 assert.equal(candidate.valid, true); assert.notEqual(candidate.resource.id, original.id);
 const saved = await h.request('POST', '/api/defines', previewBody(candidate));
 assert.equal(saved.statusCode, 201, saved.body);
 assert.deepEqual((await h.store.read()).defines.map(d => [d.id, d.entries]), [[candidate.resource.id, ['203.0.113.0/24']]]);
});
test('Define multi-node preview isolates failures, includes removed scope and save failures roll back/release lock', async t => {
 const h = await setup(t);
 const first = (await h.service.createPolicy('defines', define())).payload.resource;
 const moved = (await h.service.previewDefine({ ...first, nodeIds: ['two'] })).payload;
 assert.deepEqual(moved.configs.map(c => c.nodeId), ['one', 'two']);
 await h.service.updatePolicy('defines', first.id, previewBody(moved));
 h.failures.set('two:bird.stage', 'offline');
 h.calls.length = 0;
 const widened = (await h.service.previewDefine({ ...first, nodeIds: null })).payload;
 assert.equal(widened.valid, true);
 assert.equal(widened.configs.find(c => c.nodeId === 'two').checked, false);
 assert.deepEqual(h.calls.map(({ nodeId }) => nodeId), ['one']);
 const failed = (await h.service.previewDefine({ ...first, nodeIds: null, entries: ['203.0.113.0/24'] })).payload;
 assert.equal(failed.valid, false); assert.equal(failed.configs.find(c => c.nodeId === 'one').validation.ok, true); assert.equal(failed.configs.find(c => c.nodeId === 'two').validation.ok, false);
 h.failures.clear(); const before = await h.store.read(); h.failures.set('one:bird.apply', 'reload failed');
 const fresh = (await h.service.previewDefine({ ...first, nodeIds: null })).payload;
 await assert.rejects(() => h.service.updatePolicy('defines', first.id, previewBody(fresh)), /reload failed/);
 assert.deepEqual(await h.store.read(), before); assert.ok(h.calls.some(c => c.method === 'bird.rollback')); assert.equal((await h.deploymentService.readJournal()).active, null);
 h.failures.clear(); assert.equal((await h.service.updatePolicy('defines', first.id, previewBody(fresh))).status, 200);
});
test('Define references protect dependent configs and show direct/indirect consumers', async t => {
 const h = await setup(t);
 const d = (await h.service.createPolicy('defines', define())).payload.resource;
 const fn = (await h.service.createPolicy('functions', { name: 'allow_customer', label: 'Check Customer', nodeIds: ['one'], source: 'function allow_customer() { return net ~ CUSTOMER_V4; }' })).payload.resource;
 await h.service.createPipe({ label: 'Customer Pipe', name: 'customer_pipe', nodeIds: ['one'], family: 'ipv4', table: { name: 'master4', source: 'existing' }, peerTable: { name: 'customer4', source: 'managed' }, exportPolicy: { mode: 'combined', formAction: 'all', steps: [{ type: 'function', functionId: fn.id }] } });
 const context = (await h.service.getDefineContext(d.id)).payload;
 assert.deepEqual(context.references.map(r => r.kind), ['functions', 'pipes']); assert.deepEqual(context.references[1].via, ['Check Customer']);
 await assert.rejects(() => h.service.deletePolicy('defines', d.id), /引用/);
 await assert.rejects(() => h.service.previewDefine({ id: d.id, enabled: false }), /停用/);
 await assert.rejects(() => h.service.previewDefine({ id: d.id, name: 'RENAMED' }), /引用/);
});
test('Quoted Define symbols are visible consumers and protect rename, disable and deletion before staging', async t => {
 const h = await setup(t);
 const d = (await h.service.createPolicy('defines', define())).payload.resource;
 const fn = (await h.service.createPolicy('functions', { name: 'quoted_customer', nodeIds: ['one'], source: "function quoted_customer() { return net ~ 'CUSTOMER_V4'; }" })).payload.resource;
 assert.deepEqual((await h.service.getDefineContext(d.id)).payload.references.map(r => r.id), [fn.id]);
 h.calls.length = 0;
 await assert.rejects(() => h.service.deletePolicy('defines', d.id), /引用/);
 await assert.rejects(() => h.service.previewDefine({ id: d.id, name: 'BREAKS_QUOTED' }), /引用/);
 await assert.rejects(() => h.service.previewDefine({ id: d.id, enabled: false }), /停用/);
 assert.equal(h.calls.length, 0);
 assert.equal((await h.store.read()).defines[0].name, 'CUSTOMER_V4');
});
test('Same-named Defines on different nodes can be reviewed, renamed and deleted independently', async t => {
 const h = await setup(t);
 const first = (await h.service.createPolicy('defines', define())).payload.resource;
 const second = (await h.service.createPolicy('defines', define({ nodeIds: ['two'] }))).payload.resource;
 await h.service.createPolicy('functions', { name: 'only_on_two', label: 'Node two consumer', nodeIds: ['two'], source: 'function only_on_two() { return net ~ CUSTOMER_V4; }' });
 assert.deepEqual((await h.service.getDefineContext(first.id)).payload.references, []);
 assert.equal((await h.service.getDefineContext(second.id)).payload.references.length, 1);
 for (const name of ['RENAMED_ONE', first.name]) {
  const preview = await h.request('POST', '/api/defines/preview', { id: first.id, name });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().valid, true);
  const response = await h.request('PUT', `/api/defines/${first.id}`, previewBody(preview.json()));
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual((await h.store.read()).defines.find(d => d.id === second.id), second);
 }
 const removed = await h.request('DELETE', `/api/defines/${first.id}`);
 assert.equal(removed.statusCode, 200, removed.body);
 const protectedRename = await h.request('POST', '/api/defines/preview', { id: second.id, name: 'BREAKS_TWO' });
 assert.equal(protectedRename.statusCode, 409, protectedRename.body);
 const protectedDelete = await h.request('DELETE', `/api/defines/${second.id}`);
 assert.equal(protectedDelete.statusCode, 409, protectedDelete.body);
 assert.deepEqual((await h.store.read()).defines, [second]);
});
// Replace only the bgpq4 process. Request normalization, parsed output, locks,
// preview tickets, storage and the deployment/refresh services all stay real.
async function irrFixture(t) {
  const registry = { prefix: "203.0.113.0/24", calls: [] };
  const resolveIrr = createIrrResolver(async args => {
    registry.calls.push(args);
    registry.onLookup?.();
    const prefix = await registry.prefix;
    if (prefix === null) throw new Error("IRR offline");
    return JSON.stringify({ prefixes: [{ prefix, exact: true }] });
  });
  return { ...await setup(t, resolveIrr), registry };
}
test('IRR metadata/disable reuses saved snapshot offline; preview and apply freeze a single expansion', async t => {
 const h = await irrFixture(t);
 const source = { kind: 'irr-as-set', asSet: 'AS-EXAMPLE', server: 'rr.example', databases: [], refreshIntervalSeconds: 900, prefixLimit: 100, allowMoreSpecific: false };
 const p = (await h.service.previewDefine(define({ entrySource: source }))).payload;
 assert.equal(p.valid, true); assert.match(p.configs[0].diff, /203\.0\.113/);
 const created = await h.service.createPolicy('defines', previewBody(p)); const id = created.payload.resource.id;
 assert.deepEqual(h.registry.calls, [["-h", "rr.example", "-4", "-j", "-l", "birdbox_prefixes", "AS-EXAMPLE"]], "apply must use the preflighted snapshot without another IRR lookup");
 const files = h.calls.filter(c => c.method === 'bird.stage').at(-1).params.resources; assert.match(files[0].content, /203\.0\.113/);
 h.registry.prefix = null;
 const edited = await h.service.updatePolicy('defines', id, { label: '离线修改备注' }); assert.equal(edited.payload.resource.label, '离线修改备注');
 const disabled = await h.service.updatePolicy('defines', id, { enabled: false }); assert.equal(disabled.payload.resource.enabled, false);
 const stale = created.payload.resource;
 const current = (await h.store.read()).defines[0]; assert.deepEqual(current.entries, stale.entries); assert.deepEqual(current.sync, stale.sync);
 assert.equal(h.registry.calls.length, 1);
 await assert.rejects(() => h.service.previewDefine({ id, entrySource: { ...source, asSet: 'AS-OTHER' } }), { status: 502, code: 'IRR_LOOKUP_FAILED' });
 assert.equal(h.registry.calls.length, 2);
 assert.deepEqual((await h.store.read()).defines[0].entries, stale.entries);
});
test('IRR explicit refresh previews new prefixes and binds the reviewed snapshot to apply; stale delete is rejected', async t => {
 const h = await irrFixture(t);
 const first = await h.service.createPolicy('defines', define({ entrySource: { kind: 'irr-as-set', asSet: 'AS-EXAMPLE', server: 'rr.example', refreshIntervalSeconds: 900, prefixLimit: 100 } }));
 const id = first.payload.resource.id;
 h.registry.prefix = '198.51.100.0/24';
 const ordinary = (await h.service.previewDefine({ id })).payload; assert.equal(ordinary.changes.addedCount, 0);
 const fresh = (await h.service.previewDefine({ id, refreshSnapshot: true })).payload;
 assert.deepEqual(fresh.changes.added, ['198.51.100.0/24']); assert.deepEqual(fresh.changes.removed, ['203.0.113.0/24']);
 assert.deepEqual((await h.store.read()).defines[0].entries, ['203.0.113.0/24']);
 assert.equal(h.registry.calls.length, 2);
 h.registry.prefix = null;
 await h.service.updatePolicy('defines', id, previewBody(fresh));
 assert.equal(h.registry.calls.length, 2);
 assert.deepEqual((await h.store.read()).defines[0].entries, ['198.51.100.0/24']);
 h.calls.length = 0;
 const rejected = await h.request('DELETE', `/api/defines/${id}`, { inventoryRevision: fresh.inventoryRevision }); assert.equal(rejected.statusCode, 409); assert.equal(rejected.json().code, 'STATE_CONFLICT');
 assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
});
test('IRR synchronization rejects a response from the old node scope and leaves the current scope/snapshot intact', async t => {
 const h = await irrFixture(t);
 const d = (await h.service.createPolicy('defines', define({ entrySource: { kind: 'irr-as-set', asSet: 'AS-EXAMPLE', server: 'rr.example', refreshIntervalSeconds: 900, prefixLimit: 100 } }))).payload.resource;
 const gate = Promise.withResolvers(), started = Promise.withResolvers();
 h.registry.prefix = gate.promise;
 h.registry.onLookup = started.resolve;
 const result = h.service.syncIrrDefine(d.id).then(value => ({ value }), error => ({ error }));
 await started.promise;
 try {
   await h.service.updatePolicy('defines', d.id, { nodeIds: ['two'] });
   h.calls.length = 0;
 } finally {
   gate.resolve("198.51.100.0/24");
 }
 const finished = await result;
 assert.equal(h.registry.calls.length, 2);
 assert.match(finished.error.message, /节点范围/);
 const current = (await h.store.read()).defines[0]; assert.deepEqual(current.nodeIds, ['two']); assert.deepEqual(current.entries, ['203.0.113.0/24']);
 assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
});

test("Define rejects malformed source selectors and an IRR snapshot cannot be supplied by the browser", async t => {
  const h = await irrFixture(t);
  const source = { kind: "irr-as-set", asSet: "AS-LAB", server: "rr.example" };
  const untrusted = define({ entrySource: { ...source, kind: ["irr-as-set"] }, sync: { status: "ready", contentHash: "client-owned" } });
  await assert.rejects(h.service.createPolicy("defines", untrusted), { status: 400 });
  assert.deepEqual(h.registry.calls, []);
  assert.deepEqual(h.calls, []);
  const preview = (await h.service.previewDefine({ ...untrusted, entrySource: source })).payload;
  assert.equal(h.registry.calls.length, 1);
  assert.deepEqual(preview.resource.entries, ["203.0.113.0/24"]);
  const result = await h.service.createPolicy("defines", { ...previewBody(preview), sync: untrusted.sync });
  assert.equal(result.status, 201);
  const saved = (await h.store.read()).defines[0];
  assert.equal(saved.sync.contentHash, preview.resource.sync.contentHash);
  assert.notEqual(saved.sync.contentHash, "client-owned");
  assert.equal(h.registry.calls.length, 1);
});

test("Define discards an IRR response arriving after cancellation or a concurrent inventory edit", async t => {
  const h = await irrFixture(t);
  const input = define({ entrySource: { kind: "irr-as-set", asSet: "AS-LAB", server: "rr.example" } });
  for (const cancel of [true, false]) {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    h.registry.onLookup = started.resolve;
    h.registry.prefix = gate.promise;
    const controller = new AbortController();
    const pending = h.service.previewDefine(input, controller.signal);
    await started.promise;
    try {
      if (cancel) controller.abort();
      else await h.store.mutate(draft => { draft.nodes[0].name = "Other writer"; });
    } finally {
      gate.resolve("203.0.113.0/24");
    }
    await assert.rejects(pending, cancel ? { name: "AbortError" } : { code: "STATE_CONFLICT" });
    assert.deepEqual((await h.store.read()).defines, []);
    assert.deepEqual(h.calls, []);
  }
  assert.equal(h.registry.calls.length, 2);
});

test("IRR refresh crossing 256 exact prefixes keeps the Static configuration readable and deploys once", async t => {
  const entries = Array.from({ length: 257 }, (_, i) => ({ prefix: `10.${Math.floor(i / 256)}.${i % 256}.0/24`, exact: true }));
  let count = 256;
  const h = await setup(t, createIrrResolver(async () => JSON.stringify({ prefixes: entries.slice(0, count) })));
  const resource = (await h.service.createPolicy("defines", define({
    entrySource: { kind: "irr-as-set", asSet: "AS-LAB", server: "rr.example", prefixLimit: 1000 },
  }))).payload.resource;
  await h.service.createStatic({ nodeId: "one", name: "irr_static", defineId: resource.id, action: "blackhole",
    routeActions: { "10.0.1.0/24": "unreachable" } });
  h.calls.length = 0;
  count = 257;
  const refreshed = await h.service.syncIrrDefine(resource.id);
  assert.equal(refreshed.status, 200);
  assert.deepEqual(h.calls.map(call => call.method), ["bird.stage", "bird.apply"]);
  const current = await h.store.read();
  assert.equal(current.defines[0].entries.length, 257);
  assert.deepEqual(current.staticProtocols[0].routeActions, { "10.0.1.0/24": "unreachable" });
  assert.deepEqual(validateInventory(JSON.parse(JSON.stringify(current))), current);
  assert.match(h.calls[0].params.config, /route 10\.1\.0\.0\/24 blackhole;/);
  assert.match(h.calls[0].params.config, /route 10\.0\.1\.0\/24 unreachable;/);
});
