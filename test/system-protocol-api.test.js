import test from 'node:test';
import assert from 'node:assert/strict';
import { setupResourceApi } from './helpers/resource-api.js';
import { parseSystemProtocolRuntime } from '../src/bird-system-runtime.js';
import { normalizeDirectProtocol, normalizeKernelProtocol } from '../src/bird-system-protocols.js';
const resource = (kind, rest = {}) => ({ label: kind === 'directs' ? '业务直连' : '业务内核', name: `api_${kind}`, ipv4: true, ipv6: true, ...(kind === 'directs' ? { nodeId: 'one', interfaces: ['eth0', 'vlan*'], checkLink: true } : { nodeIds: ['one'], table: 120, scanTime: 20, learn: true, metric: 42, mergePaths: 8, gracefulRestart: true }), ...rest });
const applyBody = p => ({ ...p.resource, mode: 'apply', previewId: p.previewId, candidateHash: p.candidateHash, inventoryRevision: p.inventoryRevision });
for (const kind of ['directs', 'kernels']) {
 test(`${kind}: HTTP create → preview → apply → edit/move → disable/enable → runtime/routes → delete`, async t => {
  const h = await setupResourceApi(t), collection = kind === 'directs' ? 'directProtocols' : 'kernelProtocols';
  const before = await h.store.read();
  assert.equal((await h.app.inject({ method: 'POST', url: `/api/${kind}/preview`, payload: resource(kind) })).statusCode, 401);
  const context = (await h.request('GET', `/api/${kind}/editor-context`)).json();
  const response = await h.request('POST', `/api/${kind}/preview`, { ...resource(kind), inventoryRevision: context.inventoryRevision });
  assert.equal(response.statusCode, 200, response.body); const preview = response.json(); assert.equal(preview.valid, true); assert.equal(preview.configs.length, 1);
  assert.deepEqual(await h.store.read(), before); assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
  if (kind === 'directs') assert.match(preview.configs[0].config, /check link yes/);
  else { assert.match(preview.configs[0].config, /merge paths on limit 8/); assert.match(preview.configs[0].config, /metric 42/); }
  const created = await h.request('POST', `/api/${kind}`, applyBody(preview)); assert.equal(created.statusCode, 201, created.body); const id = created.json().resource.id;
  assert.equal(id, preview.resource.id); assert.equal(h.calls.filter(c => c.method === 'bird.stage').at(-1).params.config, preview.configs[0].config);
  const moved = (await h.request('POST', `/api/${kind}/preview`, { id, ...(kind === 'directs' ? { nodeId: 'two', interfaces: ['eth1'] } : { nodeIds: ['two'] }) })).json();
  assert.deepEqual(moved.configs.map(c => c.nodeId), ['one', 'two']); assert.doesNotMatch(moved.configs[0].config, new RegExp(`protocol (direct|kernel) api_${kind}`));
  assert.equal((await h.request('PUT', `/api/${kind}/${id}`, applyBody(moved))).statusCode, 200);
  const off = (await h.request('POST', `/api/${kind}/preview`, { id, enabled: false })).json(); assert.equal(off.valid, true);
  assert.equal((await h.request('PUT', `/api/${kind}/${id}`, applyBody(off))).statusCode, 200);
  h.calls.length = 0; const disabled = (await h.request('GET', `/api/${kind}/${id}/runtime`)).json(); assert.equal(disabled.nodes[0].protocols[0].state, 'disabled'); assert.equal(h.calls.length, 0);
  const on = (await h.request('POST', `/api/${kind}/preview`, { id, enabled: true, ipv6: false })).json(); assert.equal((await h.request('PUT', `/api/${kind}/${id}`, applyBody(on))).statusCode, 200);
  h.outputs.set('two:bird.protocol', `1002-api_${kind} ${kind === 'directs' ? 'Direct' : 'Kernel'} master4 up 12:00\n1006-  Channel ipv4\n    Routes: 3 imported, 7 exported`);
  const runtime = (await h.request('GET', `/api/${kind}/${id}/runtime`)).json(); assert.equal(runtime.nodes[0].protocols[0].state, 'up'); assert.equal(runtime.nodes[0].protocols[0].imported, 3);
  assert.equal((await h.request('GET', `/api/${kind}/${id}/routes?nodeId=two&family=ipv4&direction=${kind === 'directs' ? 'import' : 'export'}`)).statusCode, 200);
  assert.equal(h.calls.filter(c => c.method === 'bird.routes').at(-1).params.protocolName, `api_${kind}`);
  assert.equal((await h.request('GET', `/api/${kind}/${id}/routes?nodeId=one&family=ipv4`)).statusCode, 400);
  assert.equal((await h.request('GET', `/api/${kind}/${id}/routes?nodeId=two&family=ipv6`)).statusCode, 400);
  assert.equal((await h.request('GET', `/api/${kind}/${id}/routes?nodeId=two&family=ipv4&target=1.1.1.1%3Bquit`)).statusCode, 400);
  assert.equal((await h.request('DELETE', `/api/${kind}/${id}`, { inventoryRevision: preview.inventoryRevision })).statusCode, 409);
  const latest = (await h.request('GET', `/api/${kind}/editor-context?id=${id}`)).json();
  assert.equal((await h.request('DELETE', `/api/${kind}/${id}`, { inventoryRevision: latest.inventoryRevision })).statusCode, 200);
  assert.equal((await h.store.read())[collection].length, 0); assert.equal((await h.deploymentService.readJournal()).active, null);
 });
 test(`${kind}: stale candidate/revision/preflight failure preserve inventory and deployment failures rollback`, async t => {
  const h = await setupResourceApi(t); let p = (await h.service.previewSystemProtocol(kind, resource(kind))).payload;
  const create = body => kind === 'directs' ? h.service.createDirect(body) : h.service.createKernel(body);
  await assert.rejects(() => create({ ...applyBody(p), label: 'changed' }), e => e.code === 'PROTOCOL_PREVIEW_STALE');
  await assert.rejects(() => create({ ...resource(kind), mode: 'apply' }), e => e.code === 'PROTOCOL_PREVIEW_STALE');
  await h.store.mutate(draft => { draft.nodes[0].name = 'Updated'; });
  await assert.rejects(() => create(applyBody(p)), e => e.code === 'STATE_CONFLICT');
  h.failures.set('one:bird.stage', 'native preflight rejected'); p = (await h.service.previewSystemProtocol(kind, resource(kind))).payload; assert.equal(p.valid, false);
  await assert.rejects(() => create(resource(kind)), /native preflight rejected/); assert.equal(h.calls.some(c => c.method === 'bird.apply'), false);
  h.failures.clear(); const before = await h.store.read(); p = (await h.service.previewSystemProtocol(kind, resource(kind))).payload;
  h.failures.set('one:bird.apply', 'reload failed'); await assert.rejects(() => create(applyBody(p)), /reload failed/);
  assert.deepEqual(await h.store.read(), before); assert.ok(h.calls.some(c => c.method === 'bird.rollback')); assert.equal((await h.deploymentService.readJournal()).active, null);
  h.failures.clear(); assert.equal((await create(applyBody(p))).status, 201);
 });
}
test('Kernel: multi-node preview/runtime isolate errors; dual-stack queries select actual split protocol; policy scope protection', async t => {
 const h = await setupResourceApi(t);
 h.failures.set('two:bird.stage', 'node offline');
 const p = (await h.service.previewSystemProtocol('kernels', resource('kernels', { nodeIds: null }))).payload;
 assert.equal(p.valid, false); assert.equal(p.configs[0].validation.ok, true); assert.equal(p.configs[1].validation.ok, false);
 h.failures.clear(); const saved = await h.service.createKernel(resource('kernels', { nodeIds: null })); const id = saved.payload.resource.id;
 h.outputs.set('one:bird.protocol', '1002-api_kernels4 Kernel master4 up 12:00\n1006-  Routes: 0 imported, 4 exported\n1002-api_kernels6 Kernel master6 up 12:00\n1006-  Routes: 1 imported, 6 exported');
 h.failures.set('two:bird.protocol', 'timeout'); const r = (await h.request('GET', `/api/kernels/${id}/runtime`)).json();
 assert.equal(r.nodes[0].protocols[0].state, 'up'); assert.equal(r.nodes[0].protocols[0].exported, 4); assert.equal(r.nodes[0].protocols[1].exported, 6); assert.equal(r.nodes[1].protocols[0].state, 'error');
 assert.equal((await h.request('GET', `/api/kernels/${id}/routes?nodeId=one&family=ipv6&direction=export`)).statusCode, 200);
 assert.equal(h.calls.filter(c => c.method === 'bird.routes').at(-1).params.protocolName, 'api_kernels6');
 const fn = (await h.service.createPolicy('functions', { label: 'only one', name: 'only_one', nodeIds: ['one'], source: 'function only_one() { return true; }' })).payload.resource;
 await assert.rejects(() => h.service.previewSystemProtocol('kernels', { id, importPolicy: { mode: 'combined', steps: [{ type: 'function', functionId: fn.id, action: 'accept' }], formAction: 'none' } }), /Function/);
});
test('Kernel inline Filters remain independent for both families and directions without shared resources', async t => {
 const h = await setupResourceApi(t);
 const inline = (source, formAction) => ({ mode: 'custom', steps: [], filterId: null, inlineFilterSource: source, formAction });
 const payload = resource('kernels', {
  importPolicies: {
   ipv4: inline('if net ~ [ 203.0.113.0/24 ] then accept;\nreject;', 'none'),
   ipv6: inline('if net ~ [ 2001:db8:1::/48 ] then accept;\nreject;', 'none'),
  },
  exportPolicies: {
   ipv4: { mode: 'visual', policy: inline('if net ~ [ 198.51.100.0/24 ] then accept;\nreject;', 'none') },
   ipv6: { mode: 'visual', policy: inline('if net ~ [ 2001:db8:2::/48 ] then accept;\nreject;', 'none') },
  },
 });
 const preview = (await h.service.previewSystemProtocol('kernels', payload)).payload;
 assert.equal(preview.valid, true);
 assert.match(preview.configs[0].config, /203\.0\.113\.0\/24/);
 assert.match(preview.configs[0].config, /2001:db8:1::\/48/);
 assert.match(preview.configs[0].config, /198\.51\.100\.0\/24/);
 assert.match(preview.configs[0].config, /2001:db8:2::\/48/);
 assert.deepEqual(preview.resource.importPolicies.ipv4, payload.importPolicies.ipv4);
 assert.deepEqual(preview.resource.importPolicies.ipv6, payload.importPolicies.ipv6);
 assert.deepEqual(preview.resource.exportPolicies.ipv4.policy, payload.exportPolicies.ipv4.policy);
 assert.deepEqual(preview.resource.exportPolicies.ipv6.policy, payload.exportPolicies.ipv6.policy);
 assert.equal((await h.service.createKernel({ ...preview.resource, mode: 'apply', previewId: preview.previewId, candidateHash: preview.candidateHash, inventoryRevision: preview.inventoryRevision })).status, 201);
 assert.throws(() => normalizeKernelProtocol(resource('kernels', { importPolicies: { ipv4: inline('', 'none') } })), /自定义模式必须且只能配置一个 Filter/);
 assert.throws(() => normalizeKernelProtocol(resource('kernels', { importPolicies: { ipv4: { ...inline('accept;', 'none'), filterId: 'shared_filter' } } })), /自定义模式必须且只能配置一个 Filter/);
});
test('Direct/Kernel field bounds and parser distinguish missing/unknown from up and channel sums', () => {
 const defaults = normalizeKernelProtocol(resource('kernels', { id: 'k' })); assert.equal(defaults.importPolicy.formAction, 'none'); assert.equal(defaults.exportPolicy.formAction, 'all');
 assert.throws(() => normalizeDirectProtocol(resource('directs', { id: 'd', ipv4: false, ipv6: false })), /地址族/);
 assert.throws(() => normalizeDirectProtocol(resource('directs', { id: 'd', interfaces: ['eth0; quit'] })), /接口/);
 for (const field of ['metric', 'mergePaths', 'scanTime', 'table']) assert.throws(() => normalizeKernelProtocol(resource('kernels', { id: 'k', [field]: -1 })), /不合法|必须|范围/);
 assert.equal(parseSystemProtocolRuntime('x Direct master4 up now', 'y', 'Direct').state, 'not_configured');
 assert.equal(parseSystemProtocolRuntime('x Direct master4 wait now', 'x', 'Direct').state, 'unknown');
 assert.deepEqual(parseSystemProtocolRuntime('1002-d Direct --- up now\n1006-  Channel ipv4\n Routes: 2 imported, 0 exported\n Channel ipv6\n Routes: 3 imported, 0 exported', 'd', 'Direct'), { state: 'up', imported: 5, exported: 0 });
});
test('Kernel custom BIRD tables integrate with Pipe/Static, keep declarations while disabled, reject table/AF collisions, and independent import policies survive legacy edits', async t => {
 const h = await setupResourceApi(t), policy = action => ({ mode: 'form', steps: [], filterId: null, formAction: action });
 const tables = { ipv4: { name: 'business4', source: 'managed' }, ipv6: { name: 'business6', source: 'managed' } };
 const p = (await h.service.previewSystemProtocol('kernels', resource('kernels', { tables, importPolicies: { ipv4: policy('all'), ipv6: policy('none') } }))).payload;
 assert.match(p.configs[0].config, /ipv4 table business4/); assert.match(p.configs[0].config, /ipv6 table business6/);
 assert.match(p.configs[0].config, /ipv4 \{\s+table business4;\s+import all;/); assert.match(p.configs[0].config, /ipv6 \{\s+table business6;\s+import none;/);
 const saved = await h.service.createKernel(applyBody(p)), id = saved.payload.resource.id;
 await h.service.createPipe({ label: 'business', name: 'business_pipe', nodeIds: ['one'], family: 'ipv4', table: { name: 'master4', source: 'existing' }, peerTable: tables.ipv4 });
 const latest = (await h.service.previewSystemProtocol('kernels', { id, enabled: false })).payload;
 assert.equal((latest.configs[0].config.match(/ipv4 table business4;/g) ?? []).length, 1); assert.doesNotMatch(latest.configs[0].config, /protocol kernel api_kernels/);
 await h.service.updateKernel(id, applyBody(latest));
 const known = (await h.request('GET', '/api/pipes/tables')).json(); assert.ok(known.tables.some(t => t.name === 'business6' && t.source === 'managed'));
 const other = await h.service.createKernel(resource('kernels', { name: 'other_kernel', table: 130 }));
 await assert.rejects(() => h.service.createKernel(resource('kernels', { name: 'duplicate_kernel', table: 140 })), /已有 Kernel/);
 await assert.rejects(() => h.service.updateKernel(id, { enabled: true, table: 130 }), /Linux.*已有 Kernel/);
 await assert.rejects(() => h.service.previewSystemProtocol('kernels', { id, tables: { ...tables, ipv4: { name: 'business6', source: 'existing' } } }), /地址族冲突/);
 await h.service.updateKernel(id, { importPolicy: policy('all') }); const restored = (await h.store.read()).kernelProtocols.find(k => k.id === id); assert.equal(restored.importPolicies.ipv6.formAction, 'all');
 await h.service.deleteKernel(id); const after = (await h.service.previewSystemProtocol('kernels', { id: other.payload.resource.id })).payload;
 assert.match(after.configs[0].config, /ipv4 table business4;/); assert.doesNotMatch(after.configs[0].config, /ipv6 table business6;/);
});

test('system protocol preview skips remote validation when the generated config is unchanged', async t => {
  const h = await setupResourceApi(t);
  const first = (await h.request('POST', '/api/directs/preview', resource('directs'))).json();
  assert.equal(first.valid, true);
  assert.equal((await h.request('POST', '/api/directs', applyBody(first))).statusCode, 201);
  h.calls.length = 0;
  const id = first.resource.id;
  const second = (await h.request('POST', '/api/directs/preview', { id, label: '仅修改备注' })).json();
  assert.equal(second.valid, true);
  assert.equal(h.calls.filter(call => call.method === 'bird.stage').length, 0);

  h.failures.set('one:bird.stage', 'node offline');
  const applied = await h.request('PUT', `/api/directs/${id}`, applyBody(second));
  assert.equal(applied.statusCode, 200, applied.body);
  assert.deepEqual(applied.json().deployment.nodeIds, []);
  assert.equal(h.calls.filter(call => call.method === 'bird.stage' || call.method === 'bird.apply').length, 0);
});

test('Kernel timeouts affect only one protocol and cancel the underlying RPC', async t => {
  const h = await setupResourceApi(t, { protocolTimeoutMs: 35 });
  const saved = await h.service.createKernel(resource('kernels', { nodeIds: null }));
  for (const node of ['one', 'two']) {
    h.outputs.set(`${node}:bird.protocol`, '1002-api_kernels4 Kernel master4 up 12:00\n1002-api_kernels6 Kernel master6 up 12:00');
  }
  let cancelled = 0;
  h.failures.set('two:bird.protocol', ({ protocolName }, { signal }) => {
    if (protocolName !== 'api_kernels6') return null;
    return new Promise(resolve => signal.addEventListener('abort', () => {
      cancelled++;
      resolve('task stopped');
    }, { once: true }));
  });
  const result = await h.request('GET', `/api/kernels/${saved.payload.resource.id}/runtime`);
  assert.equal(result.statusCode, 200);
  const { nodes } = result.json();
  assert.deepEqual(nodes.map(node => node.protocols.map(protocol => protocol.state)), [['up', 'up'], ['up', 'error']]);
  assert.match(nodes[1].protocols[1].error, /超时/);
  assert.equal(cancelled, 1);
});

for (const kind of ['directs', 'kernels']) {
  test(`editing the first of two ${kind} keeps declaration order and metadata edits offline`, async t => {
    const h = await setupResourceApi(t);
    const url = '/api/' + kind;
    const second = kind === 'directs'
      ? { interfaces: ['eth5'] }
      : { table: 121, tables: { ipv4: { name: 'other4', source: 'managed' }, ipv6: { name: 'other6', source: 'managed' } } };
    const create = async body => {
      const res = await h.request('POST', url, body);
      assert.equal(res.statusCode, 201, res.body);
      return res.json().resource.id;
    };
    const id = await create(resource(kind));
    const next = await create(resource(kind, { name: 'second_' + kind, ...second }));
    h.calls.length = 0;
    h.failures.set('one:bird.stage', 'node offline');
    const preview = (await h.request('POST', url + '/preview', { id, label: '修改业务备注' })).json();
    assert.equal(preview.valid, true);
    const edit = await h.request('PUT', url + '/' + id, applyBody(preview));
    assert.equal(edit.statusCode, 200, edit.body);
    assert.deepEqual(edit.json().deployment.nodeIds, []);
    const collection = kind === 'directs' ? 'directProtocols' : 'kernelProtocols';
    assert.deepEqual((await h.store.read())[collection].map(item => item.id), [id, next]);
    assert.equal(h.calls.length, 0);
  });
}

test("Kernel inline symbols protect Define and RPKI edits before any node is contacted", async t => {
  const h = await setupResourceApi(t);
  const prefix = (await h.service.createPolicy("defines", {
    name: "CUSTOM_NET", label: "Local", type: "cidr4", nodeIds: ["one"], entries: ["198.51.100.0/24"],
  })).payload.resource;
  const cache = (await h.service.createRpki({
    name: "kernel_roa", label: "Local ROA", nodeIds: ["one"], sourceType: "server",
    roa4Table: "API_ROA4", roa6Table: "API_ROA6", remote: "192.0.2.100",
  })).payload.resource;
  const importPolicy = {
    mode: "custom", steps: [], filterId: null, formAction: "none",
    inlineFilterSource: 'print "API_ROA6"; if net ~ CUSTOM_NET && roa_check(API_ROA4, net, 64496) = ROA_VALID then accept; reject;',
  };
  const kernel = (await h.service.createKernel(resource("kernels", { importPolicies: { ipv4: importPolicy } }))).payload.resource;
  assert.deepEqual((await h.service.getDefineContext(prefix.id)).payload.references.map(item => item.kind), ["kernels"]);
  assert.deepEqual((await h.service.getRpkiContext(cache.id)).payload.references, [
    { id: kernel.id, kind: "kernels", label: kernel.label, symbols: ["API_ROA4"] },
  ]);
  h.calls.length = 0;
  await assert.rejects(h.service.previewDefine({ id: prefix.id, name: "BREAKS_KERNEL" }), /引用/);
  await assert.rejects(h.service.previewDefine({ id: prefix.id, enabled: false }), /停用/);
  await assert.rejects(h.service.deletePolicy("defines", prefix.id), /引用/);
  await assert.rejects(h.service.previewRpki({ id: cache.id, roa4Table: "OTHER_TABLE" }), /引用/);
  await assert.rejects(h.service.deleteRpki(cache.id), /引用/);
  await assert.rejects(h.service.previewSystemProtocol("kernels", { id: kernel.id, nodeIds: ["two"] }), /作用域不兼容/);
  assert.equal(h.calls.length, 0);
});

test("Kernel legacy nodeId and singular policies override saved modern projections on preview and PUT", async t => {
  const h = await setupResourceApi(t);
  const saved = (await h.service.createKernel(resource("kernels"))).payload.resource;
  const policy = formAction => ({ mode: "form", formAction });
  const patch = { nodeId: "two", importPolicy: policy("all"), exportPolicy: policy("none") };
  const preview = await h.request("POST", "/api/kernels/preview", { id: saved.id, ...patch });
  assert.equal(preview.statusCode, 200, preview.body);
  const p = preview.json();
  assert.deepEqual(p.resource.nodeIds, ["two"]);
  assert.deepEqual(p.configs.map(item => item.nodeId), ["one", "two"]);
  for (const family of ["ipv4", "ipv6"]) {
    assert.equal(p.resource.importPolicies[family].formAction, "all");
    assert.equal(p.resource.exportPolicies[family].policy.formAction, "none");
  }
  const applied = await h.request("PUT", "/api/kernels/" + saved.id, {
    ...patch, mode: "apply", inventoryRevision: p.inventoryRevision, previewId: p.previewId, candidateHash: p.candidateHash,
  });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.deepEqual((await h.store.read()).kernelProtocols[0], p.resource);
  const dual = (await h.service.updateKernel(saved.id, {
    ...patch, nodeIds: ["one"], exportPolicies: { ipv4: { mode: "visual", policy: policy("all") } },
  })).payload.resource;
  assert.deepEqual(dual.nodeIds, ["one"]);
  assert.equal(dual.exportPolicies.ipv4.policy.formAction, "all");
  assert.equal(dual.exportPolicies.ipv6.policy.formAction, "none");
});

test("each editor lists scope nodes from its own inventory read without SSH or filesystem settings", async t => {
  const h = await setupResourceApi(t);
  const inventory = await h.store.read();
  const revision = h.store.revisionOf(inventory);
  const nodes = inventory.nodes.map(({ id, name, routerId, transport }) => ({ id, name, routerId, transport }));
  for (const kind of ["directs", "kernels", "defines", "functions", "filters", "rpki", "source-policies"]) {
    const context = (await h.request("GET", "/api/" + kind + "/editor-context")).json();
    assert.equal(context.inventoryRevision, revision, kind);
    assert.deepEqual(context.scopeNodes, nodes, kind);
    assert.equal(context.resource, null, kind);
  }
});

test("Direct cannot silently promote an empty selection to every interface", async t => {
  const h = await setupResourceApi(t);
  const preview = (await h.request('POST', '/api/directs/preview', resource('directs'))).json();
  const id = (await h.request('POST', '/api/directs', applyBody(preview))).json().resource.id;
  for (const patch of [{ interfaces: [] }, { interfaces: ['*'], interfaceScope: 'selected' },
    { interfaces: ['eth0', '*'], interfaceScope: 'selected' }, { interfaces: [], interfaceScope: 'selected' }]) {
    const response = await h.request('POST', '/api/directs/preview', { id, ...patch });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /全部接口/);
  }
  const widened = (await h.request('POST', '/api/directs/preview', { id, interfaces: [], interfaceScope: 'all' })).json();
  assert.match(widened.configs[0].config, /interface "\*"/);
  assert.deepEqual((await h.store.read()).directProtocols[0].interfaces, ['eth0', 'vlan*']);
});
