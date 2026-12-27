import test from 'node:test';
import assert from 'node:assert/strict';
import { setupResourceApi } from './helpers/resource-api.js';
import { sourcePolicyManagedRules, sourcePolicyNames } from '../src/bird-source-policy.js';

const input = (extra = {}) => ({ label: '业务源地址出口', nodeIds: ['one', 'two'], groups: [{ egressAddress: '192.0.2.100', sources: ['198.18.100.8/24'] }], copyInternalRoutes: false, internalDefineIds: [], enabled: true, ...extra });
const accepted = p => ({ ...p.resource, mode: 'apply', inventoryRevision: p.inventoryRevision, previewId: p.previewId, candidateHash: p.candidateHash });
async function preview(h, body) { const response = await h.request('POST', '/api/source-policies/preview', body); assert.equal(response.statusCode, 200, response.body); return response.json(); }

test('source policy readonly runtime separates native rules/routes from configuration and isolates a failed node; route selectors come from saved groups', async t => {
 const h = await setupResourceApi(t), p = await preview(h, input());
 assert.equal((await h.request('POST', '/api/source-policies', accepted(p))).statusCode, 201);
 const resource = p.resource, group = resource.groups[0], names = sourcePolicyNames(resource, group), rules = sourcePolicyManagedRules([resource]);
 const snapshot = { rules: rules.map(({ priority, source, destination, table }) => ({ priority, ...(source ? { source } : {}), ...(destination ? { destination } : {}), table })), rawRules: [], persistence: { state: 'ready', error: null }, tables: [{ table: group.kernelTable, routes: [{ dst: 'default', gateway: group.egressAddress, dev: 'lab0' }], truncated: false, error: null }] };
 h.outputs.set('one:network.ip_rules.inspect', JSON.stringify(snapshot));
 h.failures.set('two:network.ip_rules.inspect', 'node offline'); h.failures.set('two:bird.protocol', 'node offline');
 h.outputs.set('one:bird.protocol', `1002-${names.staticProtocol} Static ${names.table} up 00:00\n1002-${names.kernelProtocol} Kernel ${names.table} up 00:00`);
 h.calls.length = 0; const before = await h.store.read();
 const result = await h.request('GET', `/api/source-policies/${resource.id}/runtime`); assert.equal(result.statusCode, 200, result.body);
 const [one, two] = result.json().nodes;
 assert.equal(one.rules.installed, 2); assert.equal(one.rules.persistence, 'ready'); assert.deepEqual(one.rules.missing, []);
 assert.equal(one.groups[0].kernelRoutes[0].gateway, group.egressAddress); assert.equal(one.groups[0].protocols[0].state, 'up');
 assert.equal(two.rules.installed, null); assert.match(two.rules.error, /offline/); assert.ok(two.groups[0].protocols.every(protocol => protocol.state === 'error'));
 assert.ok(h.calls.every(call => ['network.ip_rules.inspect', 'bird.protocol'].includes(call.method))); assert.deepEqual(await h.store.read(), before);
 const inspection = h.calls.find(call => call.method === 'network.ip_rules.inspect'); assert.deepEqual(inspection.params.tables, [group.kernelTable]);
 const route = await h.request('GET', `/api/source-policies/${resource.id}/routes?nodeId=one&groupId=${group.id}&target=198.51.100.1`);
 assert.equal(route.statusCode, 200, route.body); const query = h.calls.findLast(call => call.method === 'bird.routes'); assert.equal(query.params.table, names.table); assert.equal(query.params.protocolName, undefined); assert.equal(query.params.target, '198.51.100.1');
 assert.equal((await h.request('GET', `/api/source-policies/${resource.id}/routes?nodeId=one&groupId=other`)).statusCode, 400);
 assert.equal((await h.request('GET', `/api/source-policies/${resource.id}/routes?nodeId=one&groupId=${group.id}&target=1.1.1.1%3Bwhoami`)).statusCode, 400);
 snapshot.rules.pop(); snapshot.persistence.state = 'pending'; h.outputs.set('one:network.ip_rules.inspect', JSON.stringify(snapshot));
 const missing = (await h.request('GET', `/api/source-policies/${resource.id}/runtime`)).json().nodes[0]; assert.equal(missing.rules.installed, 1); assert.equal(missing.rules.missing.length, 1); assert.equal(missing.rules.persistence, 'pending');
 h.outputs.set('one:network.ip_rules.inspect', '{"rules":[],"tables":[null]}');
 const malformed = await h.request('GET', `/api/source-policies/${resource.id}/runtime`); assert.equal(malformed.statusCode, 200); assert.equal(malformed.json().nodes[0].rules.installed, null); assert.match(malformed.json().nodes[0].rules.error, /不完整/);
});

test('disabled source mappings allow a shared gateway exception without reporting false stale rules; local gateway groups are skipped', async t => {
 const h = await setupResourceApi(t), first = await preview(h, input({ nodeIds: ['one'] }));
 await h.request('POST', '/api/source-policies', accepted(first));
 const second = await preview(h, input({ nodeIds: ['one'], groups: [{ egressAddress: '192.0.2.100', sources: ['198.18.101.0/24'] }] }));
 await h.request('POST', '/api/source-policies', accepted(second));
 const disabled = await preview(h, { ...first.resource, enabled: false }); await h.request('PUT', `/api/source-policies/${first.resource.id}`, accepted(disabled));
 const gateway = sourcePolicyManagedRules([second.resource]).find(r => r.kind === 'gateway');
 const base = { rules: [{ priority: gateway.priority, destination: gateway.destination, table: gateway.table }], rawRules: [], persistence: { state: 'ready', error: null }, tables: [{ table: first.resource.groups[0].kernelTable, routes: [], error: null, truncated: false }] };
 h.outputs.set('one:network.ip_rules.inspect', JSON.stringify(base));
 const result = (await h.request('GET', `/api/source-policies/${first.resource.id}/runtime`)).json().nodes[0];
 assert.equal(result.rules.expected, 0); assert.deepEqual(result.rules.unexpected, []); assert.ok(result.groups[0].protocols.every(p => p.state === 'disabled'));
 await h.store.mutate(s => { s.nodes[0].igpAddress = '192.0.2.100'; });
 const skipped = (await h.request('GET', `/api/source-policies/${second.resource.id}/runtime`)).json().nodes[0]; assert.equal(skipped.groups[0].skipped, true); assert.deepEqual(skipped.groups[0].protocols, []);
});

test('source policy plan is local-only; full preflight freezes IDs/tables/priorities through create, scope move, disable/enable and deletion', async t => {
 const h = await setupResourceApi(t), before = await h.store.read();
 const context = (await h.request('GET', '/api/source-policies/editor-context')).json(); assert.equal(context.resource, null);
 const sketch = await preview(h, { ...input(), mode: 'plan', inventoryRevision: context.inventoryRevision });
 assert.equal(sketch.valid, undefined); assert.equal(sketch.previewId, undefined); assert.equal(h.calls.length, 0); assert.deepEqual(await h.store.read(), before);
 const p = await preview(h, { ...input(), inventoryRevision: context.inventoryRevision });
 assert.ok(p.valid); assert.equal(p.configs.length, 2); assert.deepEqual(p.resource.groups[0].sources, ['198.18.100.0/24']); assert.notEqual(p.resource.id, 'source_policy_preview');
 assert.equal(h.calls.some(c => ['bird.apply', 'network.ip_rules'].includes(c.method)), false); assert.deepEqual(await h.store.read(), before);
 assert.equal((await h.request('POST', '/api/source-policies', { ...accepted(p), groups: [{ ...p.resource.groups[0], kernelTable: 50001 }] })).json().code, 'SOURCE_POLICY_PREVIEW_STALE');
 const saved = await h.request('POST', '/api/source-policies', accepted(p)); assert.equal(saved.statusCode, 201, saved.body); const resource = saved.json().resource;
 assert.deepEqual(resource, p.resource); assert.equal(h.calls.filter(c => c.method === 'bird.stage').at(-1).params.config, p.configs[0].config);
 const rules = h.calls.filter(c => c.method === 'network.ip_rules'); assert.equal(rules.length, 2); assert.ok(rules.every(c => c.params.rules.some(r => r.table === resource.groups[0].kernelTable && r.source === '198.18.100.0/24')));
 const id = resource.id, url = `/api/source-policies/${id}`;
 const moved = await preview(h, { ...resource, nodeIds: ['two'] }); assert.deepEqual(moved.configs.map(c => c.nodeId), ['one', 'two']);
 h.calls.length = 0; assert.equal((await h.request('PUT', url, accepted(moved))).statusCode, 200);
 const removed = h.calls.find(c => c.nodeId === 'one' && c.method === 'network.ip_rules'); assert.deepEqual(removed.params.rules, []); assert.ok(removed.params.removeRules.length);
 for (const enabled of [false, true]) {
  const changed = await preview(h, { ...moved.resource, enabled }); assert.ok(changed.valid); h.calls.length = 0;
  assert.equal((await h.request('PUT', url, accepted(changed))).statusCode, 200);
  const applied = h.calls.find(c => c.nodeId === 'two' && c.method === 'network.ip_rules'); assert.equal(applied.params.rules.length > 0, enabled);
  assert.deepEqual((await h.store.read()).sourcePolicies[0].groups, moved.resource.groups);
 }
 assert.equal((await h.request('DELETE', url, { inventoryRevision: context.inventoryRevision })).json().code, 'STATE_CONFLICT');
 const latest = (await h.request('GET', `/api/source-policies/editor-context?id=${id}`)).json();
 const deleted = await h.request('DELETE', url, { inventoryRevision: latest.inventoryRevision }); assert.equal(deleted.statusCode, 200, deleted.body);
 assert.equal((await h.store.read()).sourcePolicies.length, 0); assert.ok(deleted.json().manualPlans[0].removeManagedRules.length);
 assert.equal((await h.request('GET', `/api/source-policies/editor-context?id=${id}`)).json().resource, null);
});

test('source policy scope update does not contact unchanged/offline nodes', async t => {
 const h = await setupResourceApi(t);
 const created = await h.request('POST', '/api/source-policies', accepted(await preview(h, input({ nodeIds: ['one'] }))));
 assert.equal(created.statusCode, 201, created.body);
 h.calls.length = 0;
 const expanded = await preview(h, { ...created.json().resource, nodeIds: null });
 assert.equal(expanded.valid, true);
 assert.deepEqual(h.calls.filter(call => call.method === 'bird.stage').map(call => call.nodeId), ['two']);
 h.failures.set('one:bird.stage', 'node offline'); h.failures.set('one:network.ip_rules', 'node offline');
 const applied = await h.request('PUT', `/api/source-policies/${created.json().resource.id}`, accepted(expanded));
 assert.equal(applied.statusCode, 200, applied.body);
 assert.deepEqual(applied.json().deployment.nodeIds, ['two']);
 assert.equal(h.calls.some(call => call.nodeId === 'one' && ['bird.stage', 'bird.apply', 'network.ip_rules'].includes(call.method)), false);
});

test('source policy CAS, candidate expiry/missing proof and cross-resource IDs cannot apply a different reviewed plan', async t => {
 const h = await setupResourceApi(t), p = await preview(h, input());
 assert.equal((await h.request('POST', '/api/source-policies', { ...input(), mode: 'apply' })).json().code, 'SOURCE_POLICY_PREVIEW_STALE');
 assert.equal((await h.request('POST', '/api/source-policies', { ...accepted(p), candidateHash: 'wrong' })).json().code, 'SOURCE_POLICY_PREVIEW_STALE');
 await h.store.mutate(s => { s.nodes[0].name = 'changed elsewhere'; }); h.calls.length = 0;
 assert.equal((await h.request('POST', '/api/source-policies', accepted(p))).json().code, 'STATE_CONFLICT'); assert.equal(h.calls.length, 0);
 const revision = (await h.request('GET', '/api/source-policies/editor-context')).json().inventoryRevision;
 const refreshed = await preview(h, { ...input(), inventoryRevision: revision }); assert.equal((await h.request('POST', '/api/source-policies', accepted(refreshed))).statusCode, 201);
 const second = await preview(h, input({ groups: [{ egressAddress: '192.0.2.101', sources: ['198.18.101.0/24'] }] }));
 assert.equal((await h.request('PUT', `/api/source-policies/${refreshed.resource.id}`, accepted(second))).json().code, 'SOURCE_POLICY_PREVIEW_STALE');
});

test('source policy full bundles isolate node preflight failure; Agent rule failure rolls back BIRD, rules, inventory and lock', async t => {
 const h = await setupResourceApi(t);
 await h.store.mutate(s => s.defines.push({ id: 'irr', name: 'INTERNAL_IRR4', label: 'Internal IRR', type: 'cidr4', nodeIds: null, enabled: true, entries: ['203.0.113.0/24'], entrySource: { kind: 'irr-as-set', asSet: 'AS-LAB', server: 'rr.example', databases: [], refreshIntervalSeconds: 900, prefixLimit: 100, allowMoreSpecific: false }, sync: { status: 'ready', contentHash: 'test', lastAttemptAt: null, lastSuccessAt: null, nextRefreshAt: null, error: null } }));
 const body = input({ copyInternalRoutes: true, internalDefineIds: ['irr'] }), before = await h.store.read();
 h.failures.set('one:bird.stage', 'node timeout'); const bad = await preview(h, body); assert.equal(bad.valid, false); assert.equal(bad.configs.find(c => c.nodeId === 'two').validation.ok, true);
 assert.ok(h.calls.filter(c => c.method === 'bird.stage').every(c => c.params.resources.some(r => r.content.includes('INTERNAL_IRR4'))));
 assert.equal((await h.request('POST', '/api/source-policies', accepted(bad))).json().code, 'SOURCE_POLICY_PREVIEW_STALE'); assert.deepEqual(await h.store.read(), before);
 h.failures.clear(); const good = await preview(h, body);
 let failures = 0; h.failures.set('two:network.ip_rules', () => failures++ === 0 ? 'rule installation failed' : null);
 const failed = await h.request('POST', '/api/source-policies', accepted(good)); assert.equal(failed.statusCode, 502, failed.body);
 assert.deepEqual(await h.store.read(), before); assert.ok(h.calls.some(c => c.method === 'bird.rollback')); assert.ok(h.calls.some(c => c.method === 'network.ip_rules' && !c.params.rules.length && c.params.removeRules.length));
 assert.equal((await h.deploymentService.readJournal()).active, null);
 h.failures.clear(); assert.equal((await h.request('POST', '/api/source-policies', accepted(good))).statusCode, 201);
});

test('source policy interrupted journal recovers system rules without request-scoped hooks and retains journal on rule failure', async t => {
 const h = await setupResourceApi(t);
 const created = await h.request('POST', '/api/source-policies', input()); assert.equal(created.statusCode, 201, created.body);
 const before = await h.store.read(), after = structuredClone(before);
 after.sourcePolicies[0].groups[0].sources = ['198.18.101.0/24'];
 const journal = await h.deploymentService.beginJournal(before, after, ['one', 'two']);
 h.calls.length = 0; h.failures.set('two:network.ip_rules', 'Agent offline');
 await assert.rejects(() => h.deploymentService.recover(), /Agent offline/);
 assert.equal((await h.deploymentService.readJournal()).active.id, journal.id); assert.deepEqual(await h.store.read(), before);
 h.failures.clear(); await h.deploymentService.recover();
 assert.deepEqual((await h.store.read()).sourcePolicies[0].groups[0].sources, ['198.18.101.0/24']);
 assert.equal((await h.deploymentService.readJournal()).active, null);
 const rules = h.calls.filter(c => c.method === 'network.ip_rules');
 assert.ok(rules.some(c => c.params.removeRules.some(r => r.source === '198.18.100.0/24') && c.params.rules.some(r => r.source === '198.18.101.0/24')));
 const rollback = await h.deploymentService.beginJournal(after, before, ['one', 'two']); await h.deploymentService.setJournalDirection(rollback, 'rollback');
 await h.deploymentService.recover(); assert.equal((await h.deploymentService.readJournal()).active, null);
});

test('source-only edits apply Agent rules without switching BIRD and can restore both nodes on failure', async t => {
  const h = await setupResourceApi(t);
  const created = await h.request('POST', '/api/source-policies', accepted(await preview(h, input())));
  assert.equal(created.statusCode, 201, created.body);
  const before = await h.store.read();
  const original = created.json().resource;
  const updated = { ...original, groups: [{ ...original.groups[0], sources: ['198.18.101.0/24'] }] };
  const url = `/api/source-policies/${original.id}`;
  h.calls.length = 0;
  const review = await preview(h, updated);
  assert.equal(review.valid, true);
  assert.ok(review.configs.every(item => !item.checked));
  assert.deepEqual(h.calls, []);
  let attempts = 0;
  h.failures.set('two:network.ip_rules', () => attempts++ === 0 ? 'failed to install source rule' : null);
  const failed = await h.request('PUT', url, accepted(review));
  assert.equal(failed.statusCode, 502, failed.body);
  assert.deepEqual(await h.store.read(), before);
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method, call.params.rules.find(r => r.kind === 'source')?.source]), [
    ['one', 'network.ip_rules', '198.18.101.0/24'], ['two', 'network.ip_rules', '198.18.101.0/24'],
    ['two', 'network.ip_rules', '198.18.100.0/24'], ['one', 'network.ip_rules', '198.18.100.0/24'],
  ]);
  h.calls.length = 0;
  const saved = await h.request('PUT', url, accepted(review));
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().deployment.nodeIds, ['one', 'two']);
  assert.deepEqual(h.calls.map(call => call.method), ['network.ip_rules', 'network.ip_rules']);
  assert.ok(h.calls.every(call => call.params.removeRules.some(rule => rule.source === '198.18.100.0/24')));
  assert.deepEqual((await h.store.read()).sourcePolicies[0].groups, review.resource.groups);
  h.calls.length = 0;
  const unchanged = await preview(h, saved.json().resource);
  assert.equal((await h.request('PUT', url, accepted(unchanged))).statusCode, 200);
  assert.deepEqual(h.calls, []);
});

test('source-only recovery skips BIRD and excludes the local gateway node', async t => {
  const h = await setupResourceApi(t);
  await h.store.mutate(state => { state.nodes[0].igpAddress = '192.0.2.100'; });
  const created = await h.request('POST', '/api/source-policies', input());
  assert.equal(created.statusCode, 201, created.body);
  const before = await h.store.read(), after = structuredClone(before);
  after.sourcePolicies[0].groups[0].sources = ['198.18.101.0/24'];
  await h.deploymentService.beginJournal(before, after, ['two']);
  h.calls.length = 0;
  await h.deploymentService.recover();
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method]), [['two', 'network.ip_rules']]);
  assert.deepEqual((await h.store.read()).sourcePolicies[0].groups, after.sourcePolicies[0].groups);
  h.calls.length = 0;
  const restore = await preview(h, before.sourcePolicies[0]);
  const saved = await h.request('PUT', `/api/source-policies/${restore.resource.id}`, accepted(restore));
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(h.calls.map(call => [call.nodeId, call.method]), [['two', 'network.ip_rules']]);
});

test("legacy gateway overlap allows the original mapping but not a new gateway inside the same CIDR", async t => {
  const h = await setupResourceApi(t);
  const initial = await preview(h, input());
  const result = await h.request("POST", "/api/source-policies", accepted(initial));
  assert.equal(result.statusCode, 201, result.body);
  await h.store.mutate(draft => {
    // Simulate an older inventory that predates gateway checks.
    draft.sourcePolicies[0].groups[0].egressAddress = "198.18.100.1";
  });
  const before = await h.store.read();
  const legacy = before.sourcePolicies[0];
  const path = "/api/source-policies";
  const overlapping = { ...legacy, groups: [{ ...legacy.groups[0], egressAddress: "198.18.100.2" }] };
  h.calls.length = 0;
  for (const [method, url, body] of [
    ["POST", path + "/preview", { ...overlapping, mode: "plan" }],
    ["POST", path + "/preview", overlapping],
    ["PUT", path + "/" + legacy.id, overlapping],
  ]) {
    const rejected = await h.request(method, url, body);
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.json().error, /198\.18\.100\.2 .*198\.18\.100\.0\/24/);
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(await h.store.read(), before);
  const renamed = await preview(h, { ...legacy, label: "旧映射改名" });
  assert.equal(renamed.valid, true);
  const repaired = await preview(h, { ...legacy, groups: [{ ...legacy.groups[0], egressAddress: "192.0.2.102" }] });
  assert.equal(repaired.valid, true);
  const saved = await h.request("PUT", path + "/" + legacy.id, accepted(repaired));
  assert.equal(saved.statusCode, 200, saved.body);
});

test("a reviewed source policy edit cannot be sent to the create endpoint", async t => {
  const h = await setupResourceApi(t);
  const create = await preview(h, input());
  const path = "/api/source-policies";
  assert.equal((await h.request("POST", path, accepted(create))).statusCode, 201);
  const edit = await preview(h, { ...create.resource, label: "edited label" });
  const before = await h.store.read();
  h.calls.length = 0;
  const rejected = await h.request("POST", path, accepted(edit));
  assert.equal(rejected.statusCode, 409);
  assert.equal(rejected.json().code, "STATE_CONFLICT");
  assert.equal(h.calls.length, 0);
  assert.deepEqual(await h.store.read(), before);
});

test("automatic egress allocation reserves Kernel and explicit table IDs before preview, then survives edit and read", async (t) => {
  const h = await setupResourceApi(t);
  await h.service.createKernel({
    label: "Other", name: "owned_kernel", nodeIds: ["one"], ipv4: true, ipv6: false, table: 200,
  });
  const p = await preview(h, input({
    groups: [
      { egressAddress: "192.0.2.102", sources: ["198.18.101.0/24"] },
      { egressAddress: "192.0.2.103", sources: ["198.18.102.0/24"], kernelTable: 201, ruleSlot: 0 },
    ],
  }));
  const { groups } = p.resource;
  assert.deepEqual(groups.map(({ kernelTable, ruleSlot }) => [kernelTable, ruleSlot]), [[202, 1], [201, 0]]);
  const response = await h.request("POST", "/api/source-policies", accepted(p));
  assert.equal(response.statusCode, 201, response.body);
  const saved = (await h.store.read()).sourcePolicies[0];
  assert.deepEqual(saved.groups, groups);
  const changed = await preview(h, { ...saved, groups: [...groups].reverse().map(({ id, sources, egressAddress }) => ({ id, sources, egressAddress })) });
  assert.deepEqual(changed.resource.groups, [...groups].reverse());
  const update = await h.request("PUT", `/api/source-policies/${saved.id}`, accepted(changed));
  assert.equal(update.statusCode, 200, update.body);
  const latest = await h.store.read();
  assert.deepEqual(latest.sourcePolicies[0].groups, changed.resource.groups);
  assert.equal(latest.kernelProtocols[0].table, 200);
});

test("Agent rule limits reject a 4097th rule before preview or apply, preserving historical node isolation", async t => {
  const h = await setupResourceApi(t);
  const policies = Array.from({ length: 4 }, (_, index) => input({
    id: "policy_" + index, nodeIds: ["one"], rulePriorityBase: 10000 + index * 1024,
    groups: Array.from({ length: 16 }, (_, slot) => ({
      id: "gateway_" + slot, egressAddress: "172.20.0." + (slot + 1), kernelTable: 400 + index * 16 + slot, ruleSlot: slot,
      sources: Array.from({ length: slot === 0 ? 60 : 64 }, (_, i) => `10.${index}.${slot}.${i}/32`),
    })),
  }));
  await h.store.mutate(state => { state.sourcePolicies = structuredClone(policies); });
  const change = policies[0];
  change.groups[0].sources.push("10.0.0.60/32");
  for (const [method, path] of [["POST", "preview"], ["PUT", change.id]]) {
    const response = await h.request(method, "/api/source-policies/" + path, change);
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, "IP_RULE_LIMIT");
    assert.match(response.json().error, /4097.*4096/);
  }
  assert.deepEqual(h.calls, []);
  const unchanged = await h.store.read();
  assert.equal(sourcePolicyManagedRules(unchanged.sourcePolicies).length, 4096);
  await h.store.mutate(state => { state.sourcePolicies = structuredClone(policies); });
  assert.equal(sourcePolicyManagedRules((await h.store.read()).sourcePolicies).length, 4097);
  const other = await preview(h, input({ nodeIds: ["two"] }));
  assert.equal(other.valid, true);
  assert.ok(h.calls.every(call => call.nodeId === "two"));
  const reduced = structuredClone(change);
  reduced.groups[0].sources.pop();
  const fix = await preview(h, reduced);
  assert.equal(fix.valid, true);
  assert.equal(fix.manualPlans[0].managedRules.length, 4096);
});

test("a manual plan upgrades only installed legacy helpers and never replays old source rules on a normal restart", async t => {
  const h = await setupResourceApi(t);
  const resource = index => input({
    id: "policy_" + index, nodeIds: ["one"], rulePriorityBase: 10000 + index * 1024,
    groups: [{ id: "gw", egressAddress: "172.20.0.1", sources: [`10.${index}.0.0/24`], kernelTable: 400 + index, ruleSlot: 0 }],
  });
  await h.store.mutate(state => {
    Object.assign(state.nodes[0], { transport: "local", deploymentMode: "legacy" });
    state.sourcePolicies = [resource(1), resource(2)];
  });
  const change = resource(1);
  change.groups[0].sources = ["10.1.1.0/24"];
  const result = await preview(h, { ...change, mode: "plan" });
  assert.equal(result.manualPlans[0].applyScript, null);
  assert.equal(result.manualPlans[0].systemdInstallScript, null);
  assert.deepEqual(result.ruleChanges[0].removeRules.map(rule => rule.source), ["10.1.0.0/24"]);
  assert.deepEqual(result.ruleChanges[0].addRules.map(rule => rule.source), ["10.1.1.0/24"]);
  const saved = await h.request("PUT", "/api/source-policies/" + change.id, change);
  assert.equal(saved.statusCode, 200, saved.body);
  const [plan] = saved.json().manualPlans;
  assert.equal(plan.management, "local");
  assert.deepEqual(plan.managedRules.map(rule => rule.kind), ["gateway", "source"]);
  assert.doesNotMatch(plan.applyScript, /10\.2\.0\.0/);
  const installer = plan.systemdInstallScript;
  assert.match(installer, /if .*policy_2\.service.*grep -Fq.*policy_2\.sh.*then/);
  assert.match(installer, /systemctl try-restart 'birdbox-source-policy-policy_2\.service'/);
  assert.doesNotMatch(installer, /systemctl enable 'birdbox-source-policy-policy_2/);
  const helper = installer.split("write_file '/usr/local/lib/birdbox/source-policy-policy_1.sh'").at(-1).split("\nBIRDBOX_SOURCE_POLICY_HELPER")[0];
  assert.match(helper, /10\.1\.1\.0\/24/);
  assert.doesNotMatch(helper, /10\.2\.0\.0|10\.1\.0\.0|172\.20\.0\.1/);
  assert.match(installer, /rule del .*10\.1\.0\.0/);
  const { spawnSync } = await import("node:child_process");
  assert.equal(spawnSync("/bin/sh", ["-n"], { input: installer, encoding: "utf8" }).status, 0);
  assert.deepEqual(h.calls, []);
});

test("three-router exit move restores the full rule set on refusal and leaves no routes after disable", async t => {
  const { validateInventory } = await import("../src/bird.js");
  const { configBundleForNode } = await import("../src/inventory-domain.js");
  const ids = ["a", "b", "c"];
  const inventory = validateInventory({
    nodes: ids.map((id, index) => ({
      id, name: id, transport: "agent", deploymentMode: "include",
      routerId: "192.0.2." + (index + 1), igpAddress: "10.0.0." + (index + 1),
    })),
    defines: [{ id: "internal", nodeIds: ids, name: "INTERNAL_LAN", label: "内部地址",
      type: "cidr4", entries: ["10.0.0.0/8"], enabled: true }],
  });
  const h = await setupResourceApi(t, { inventory });
  const files = state => state.nodes.map(node => configBundleForNode(state, node).main);
  const original = files(await h.store.read());
  const payload = input({ nodeIds: ids, internalDefineIds: ["internal"], copyInternalRoutes: true, groups: [
    { egressAddress: "10.0.0.2", sources: ["198.18.1.0/24"] },
    { egressAddress: "10.0.0.3", sources: ["198.18.1.0/24"] },
  ] });
  const conflict = await h.request("POST", "/api/source-policies/preview", payload);
  assert.equal(conflict.statusCode, 400, conflict.body);
  assert.deepEqual(h.calls, []);
  payload.groups[1].sources = ["198.18.2.0/24"];
  const plan = await preview(h, payload);
  const tableIds = resource => resource.groups.map(group => group.kernelTable);
  assert.deepEqual(tableIds(plan.resource), [200, 201]);
  const created = await h.request("POST", "/api/source-policies", accepted(plan));
  assert.equal(created.statusCode, 201, created.body);
  const before = await h.store.read();
  const beforeFiles = files(before);
  assert.equal(beforeFiles[0].match(/if net ~ INTERNAL_LAN then accept;/g)?.length, 2);
  const rulesFor = id => h.calls.filter(call => call.nodeId === id && call.method === "network.ip_rules")
    .map(call => call.params.rules);
  const lastRules = () => ids.map(id => rulesFor(id).at(-1));
  const originalRules = lastRules();
  function checkRules(rules, exits) {
    for (let i = 0; i < ids.length; i++) {
      const local = "10.0.0." + (i + 1);
      const expected = [];
      for (const [index, gateway] of exits.entries()) {
        if (gateway === local) continue;
        expected.push(gateway + "/32 main", "198.18." + (index + 1) + ".0/24 " + (200 + index));
      }
      assert.deepEqual(rules[i].map(item => item.kind === "gateway"
        ? item.destination + " " + (item.table === 254 ? "main" : item.table)
        : item.source + " " + item.table).sort(), expected.sort());
    }
  }
  checkRules(originalRules, ["10.0.0.2", "10.0.0.3"]);
  assert.doesNotMatch(beforeFiles[1], /recursive 10\.0\.0\.2;/);
  assert.doesNotMatch(beforeFiles[2], /recursive 10\.0\.0\.3;/);
  const edit = structuredClone(plan.resource);
  const url = "/api/source-policies/" + edit.id;
  edit.groups[0].egressAddress = "10.0.0.1";
  const moved = await preview(h, edit);
  assert.deepEqual(tableIds(moved.resource), [200, 201]);
  h.calls.length = 0;
  h.failures.set("b:bird.apply", { ok: false, stdout: "", stderr: "refused", code: "APPLY_NOT_STARTED" });
  const failed = await h.request("PUT", url, accepted(moved));
  assert.equal(failed.statusCode, 502, failed.body);
  assert.deepEqual(rulesFor("a").map(rules => rules.length), [2, 4]);
  assert.deepEqual(rulesFor("a").at(-1), originalRules[0]);
  assert.ok(h.calls.some(call => call.nodeId === "a" && call.method === "bird.rollback"));
  assert.ok(!h.calls.some(call => call.nodeId === "c" && ["network.ip_rules", "bird.apply"].includes(call.method)));
  const restored = failed.json().deployment.nodeResults.find(row => row.nodeId === "a");
  assert.equal(restored.configRollback, "confirmed");
  assert.equal(restored.rulesRollback, "confirmed");
  const afterFailure = await h.store.read();
  assert.equal(h.store.revisionOf(afterFailure), h.store.revisionOf(before));
  assert.deepEqual(files(afterFailure), beforeFiles);
  h.failures.clear();
  const retry = await h.request("PUT", url, accepted(await preview(h, edit)));
  assert.equal(retry.statusCode, 200, retry.body);
  checkRules(lastRules(), ["10.0.0.1", "10.0.0.3"]);
  const off = await preview(h, { ...retry.json().resource, enabled: false });
  const disabled = await h.request("PUT", url, accepted(off));
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.deepEqual(lastRules(), [[], [], []]);
  const final = await h.store.read();
  assert.equal(h.store.revisionOf(final), h.store.revisionOf(before) + 2);
  assert.deepEqual(files(final), original);
});
