import test from 'node:test';
import assert from 'node:assert/strict';
import { setupResourceApi } from './helpers/resource-api.js';
import { parseRpkiRuntime, parseRoaEntries } from '../src/bird-rpki-runtime.js';
const server = (rest = {}) => ({ label: '验证缓存', name: 'api_rtr', nodeIds: ['one'], sourceType: 'server', roa4Table: 'API_ROA4', roa6Table: 'API_ROA6', remote: '192.0.2.100', ...rest });
const apply = p => ({ ...p.resource, mode: 'apply', inventoryRevision: p.inventoryRevision, previewId: p.previewId, candidateHash: p.candidateHash });
const requestPreview = async (h, body) => { const r = await h.request('POST', '/api/rpki/preview', body); assert.equal(r.statusCode, 200, r.body); return r.json(); };
test('RPKI HTTP readonly preview → create → edit → single stack → stop → delete, with bound full config and CAS', async t => {
 const h = await setupResourceApi(t), initial = await h.store.read();
 assert.equal((await h.app.inject({method:'POST',url:'/api/rpki/preview',payload:server()})).statusCode,401);
 const context = (await h.request('GET','/api/rpki/editor-context')).json();
 const preview = await requestPreview(h, {...server(), inventoryRevision:context.inventoryRevision});
 assert.equal(preview.valid,true); assert.deepEqual(await h.store.read(),initial); assert.equal(h.calls.some(c=>c.method==='bird.apply'),false);
 const created = await h.request('POST','/api/rpki',apply(preview)); assert.equal(created.statusCode,201,created.body);
 const id = created.json().resource.id;
 assert.equal(h.calls.filter(c=>c.method==='bird.stage').at(-1).params.config,preview.configs[0].config);
 const edit = await requestPreview(h,{id,label:'双栈缓存'}); assert.equal(h.calls.filter(c=>c.method==='bird.stage').length,2);
 h.failures.set('one:bird.stage','node offline');
 const edited = await h.request('PUT',`/api/rpki/${id}`,apply(edit)); assert.equal(edited.statusCode,200,edited.body); assert.deepEqual(edited.json().deployment.nodeIds,[]);
 assert.equal(h.calls.filter(c=>c.method==='bird.stage').length,2); h.failures.clear();
 const v6 = await requestPreview(h,{id,roa4Table:null}); assert.equal(v6.resource.roa4Table,null); assert.doesNotMatch(v6.configs[0].config,/roa4 table API_ROA4/);
 assert.equal((await h.request('PUT',`/api/rpki/${id}`,apply(v6))).statusCode,200);
 const stopped=await requestPreview(h,{id,enabled:false}); assert.equal(stopped.valid,true); assert.doesNotMatch(stopped.configs[0].config,/protocol rpki/);
 assert.match(h.calls.filter(c=>c.method==='bird.stage').at(-1).params.config,/protocol rpki/,'disabled resource must still be preflighted while active');
 assert.equal((await h.request('PUT',`/api/rpki/${id}`,apply(stopped))).statusCode,200);
 const latest=(await h.request('GET',`/api/rpki/editor-context?id=${id}`)).json();
 assert.equal((await h.request('DELETE',`/api/rpki/${id}`,{inventoryRevision:latest.inventoryRevision})).statusCode,200);
 assert.equal((await h.store.read()).rpki.length,0);
 assert.equal((await h.request('GET',`/api/rpki/editor-context?id=${id}`)).json().resource,null);
});
test('RPKI secret-bearing preview is redacted, freezes exact credentials including new-resource placeholders and refuses stale or tampered candidates',async t=>{
 const h=await setupResourceApi(t);
 const p=await requestPreview(h,server({authentication:'md5',password:'test-only-md5-secret'}));
 assert.equal(p.resource.password,'********'); assert.doesNotMatch(JSON.stringify(p),/test-only-md5-secret/);
 assert.match(h.calls.filter(c=>c.method==='bird.stage').at(-1).params.config,/test-only-md5-secret/);
 const saved=await h.request('POST','/api/rpki',apply(p)); assert.equal(saved.statusCode,201,saved.body);
 const current=(await h.store.read()).rpki[0]; assert.equal(current.password,'test-only-md5-secret');
 const modified=await requestPreview(h,{id:current.id,label:'更新备注'});
 assert.equal((await h.request('PUT',`/api/rpki/${current.id}`,{...apply(modified),remote:'192.0.2.200'})).json().code,'RPKI_PREVIEW_STALE');
 await h.service.createPolicy('defines',{name:'PREF',type:'expression',value:'150'});
 const rejected=await h.request('PUT',`/api/rpki/${current.id}`,apply(modified)); assert.equal(rejected.statusCode,409); assert.equal(rejected.json().code,'STATE_CONFLICT');
 const refreshed=await requestPreview(h,{id:current.id,label:'最新备注'}); assert.equal((await h.request('PUT',`/api/rpki/${current.id}`,apply(refreshed))).statusCode,200);
 assert.equal((await h.store.read()).rpki[0].password,'test-only-md5-secret');
 const ssh=await requestPreview(h,{id:current.id,transport:'ssh',authentication:'none',password:null,birdPrivateKey:'/test/private',remotePublicKey:'/test/public',user:'bird'});
 assert.doesNotMatch(JSON.stringify(ssh),/\/test\/(private|public)/);
 assert.equal((await h.request('PUT',`/api/rpki/${current.id}`,apply(ssh))).statusCode,200);
 assert.equal((await h.store.read()).rpki[0].birdPrivateKey,'/test/private');
});
test('RPKI old/new node scopes are preflighted; node failures are isolated; failed deployment rolls back and releases lock',async t=>{
 const h=await setupResourceApi(t); const created=await h.service.createRpki(server()); const id=created.payload.resource.id;
 const moved=await requestPreview(h,{id,nodeIds:['two']}); assert.deepEqual(new Set(moved.configs.map(c=>c.nodeId)),new Set(['one','two']));
 assert.doesNotMatch(moved.configs.find(c=>c.nodeId==='one').config,/protocol rpki/);
 await h.service.updateRpki(id,apply(moved));
 h.failures.set('one:bird.stage','节点预检超时');
 const invalid=await requestPreview(h,{id,nodeIds:null}); assert.equal(invalid.valid,false); assert.equal(invalid.configs.find(c=>c.nodeId==='one').validation.ok,false); assert.equal(invalid.configs.find(c=>c.nodeId==='two').validation.ok,true);
 assert.equal((await h.request('PUT',`/api/rpki/${id}`,apply(invalid))).json().code,'RPKI_PREVIEW_STALE');
 h.failures.clear(); const ready=await requestPreview(h,{id,nodeIds:null}); const before=await h.store.read(); h.calls.length=0;
 h.failures.set('one:bird.apply','apply failed');
 await assert.rejects(()=>h.service.updateRpki(id,apply(ready)),/apply failed/);
 assert.deepEqual(await h.store.read(),before); assert.ok(h.calls.some(c=>c.method==='bird.rollback'));
 h.failures.clear(); assert.equal((await h.service.updateRpki(id,apply(ready))).status,200);
});
test('RPKI dependencies protect symbols, scope, disable and delete; file/source transitions use full bundles',async t=>{
 const h=await setupResourceApi(t); const r=(await h.service.createRpki(server())).payload.resource;
 await h.service.createPolicy('functions',{name:'validate_rpki',nodeIds:['one'],source:'function validate_rpki() { return roa_check(API_ROA4, net, bgp_path.last) = ROA_VALID; }'});
 const context=(await h.request('GET',`/api/rpki/editor-context?id=${r.id}`)).json(); assert.equal(context.references.length,1); assert.deepEqual(context.references[0].symbols,['API_ROA4']);
 for(const patch of [{roa4Table:'RENAMED'}, {nodeIds:['two']}, {enabled:false}]) await assert.rejects(()=>h.service.previewRpki({id:r.id,...patch}),/引用|作用域|停用/);
 await assert.rejects(()=>h.service.deleteRpki(r.id),/引用/);
 const file=await requestPreview(h,{id:r.id,sourceType:'file',file4:'/etc/bird/roa4.conf',file6:'/etc/bird/roa6.conf'});
 assert.match(file.configs[0].config,/protocol static api_rtr_v4/); assert.match(file.configs[0].config,/include "\/etc\/bird\/roa4.conf"/);
 await h.service.updateRpki(r.id,apply(file));
 const back=await requestPreview(h,{id:r.id,sourceType:'server',remote:'192.0.2.101'}); assert.equal(back.resource.sourceType,'server');
 await assert.rejects(()=>h.service.previewRpki(server({name:'another',roa4Table:'API_ROA4'})),/冲突|重复/);
 for(const patch of [{roa4Table:null,roa6Table:null},{minVersion:2,maxVersion:0},{sourceType:'file',file4:'relative'},{transport:'ssh'}]) await assert.rejects(()=>h.service.previewRpki({id:r.id,sourceType:'server',remote:'192.0.2.100',...patch}));
});
test('RPKI runtime isolates nodes, respects saved names/families and disabled resources never contact nodes',async t=>{
 const h=await setupResourceApi(t); const r=(await h.service.createRpki(server({nodeIds:null}))).payload.resource;
 h.outputs.set('one:bird.protocol','1002-api_rtr RPKI --- up 00:00 Established\n1006-  Status: Established\n Channel roa4\n  State: UP\n  Table: API_ROA4\n  Routes: 2 imported, 0 exported\n Channel roa6\n  State: UP\n  Table: API_ROA6\n  Routes: 1 imported, 0 exported'); h.failures.set('two:bird.protocol','节点超时');
 const runtime=(await h.request('GET',`/api/rpki/${r.id}/runtime`)).json(); assert.equal(runtime.nodes[0].protocols[0].rtrState,'Established'); assert.equal(runtime.nodes[1].protocols[0].state,'error');
 h.outputs.set('one:bird.routes','Table API_ROA4:\n203.0.113.0/24-28 AS64512 [api_rtr 00:00] * (100)'); h.calls.length=0;
 const roas=await h.request('GET',`/api/rpki/${r.id}/roas?nodeId=one&family=ipv4&table=untrusted`); assert.equal(roas.statusCode,200,roas.body); assert.equal(roas.json().entries[0].maxLength,28); assert.equal(h.calls.at(-1).params.table,'API_ROA4');
 assert.equal((await h.request('GET',`/api/rpki/${r.id}/roas?nodeId=one&family=bogus`)).statusCode,400);
 await h.service.updateRpki(r.id,{enabled:false}); h.calls.length=0;
 const disabled=(await h.request('GET',`/api/rpki/${r.id}/runtime`)).json(); assert.equal(disabled.nodes[0].protocols[0].state,'disabled');
 assert.deepEqual((await h.request('GET',`/api/rpki/${r.id}/roas?nodeId=one&family=ipv4`)).json().entries,[]); assert.equal(h.calls.length,0);
});
test('RPKI parser separates RTR state from channel counts; ROA parser handles real IPv4/IPv6 syntax and bounded output',()=>{
 const parsed=parseRpkiRuntime('1002-cache RPKI --- start 00:00 Transport-Error\n1006-  Status: Transport-Error\n Channel roa4\n  State: DOWN\n  Table: R4\n  Routes: 7 imported, 0 exported\n1002-other RPKI --- up 00:00 Established\n Status: Established','cache','RPKI');
 assert.equal(parsed.state,'start'); assert.equal(parsed.rtrState,'Transport-Error'); assert.equal(parsed.channels[0].imported,7);
 assert.equal(parseRpkiRuntime('no match','cache','RPKI').state,'not_configured');
 assert.equal(parseRoaEntries('1007- 2001:db8::/32-48 AS0 [file_v6 00:00] * (200)','ipv6').entries[0].asn,0);
 const many=Array.from({length:201},(_,i)=>`198.18.${i}.0/24-28 AS64512 [cache 00:00] * (100)`).join('\n');
 assert.equal(parseRoaEntries(many,'ipv4').entries.length,200); assert.equal(parseRoaEntries(many,'ipv4').truncated,true);
});

test("disabling a resource validates both the actual removal and the re-enabled draft", async t => {
  const h = await setupResourceApi(t);
  const created = (await h.request("POST", "/api/rpki", apply(await requestPreview(h, server())))).json();
  const { id } = created.resource;
  h.calls.length = 0;
  h.failures.set("one:bird.stage", params => !params.config.includes("protocol rpki") && "removed protocol is still referenced");
  const invalid = await requestPreview(h, { id, enabled: false });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.configs[0].checked, true);
  assert.match(invalid.configs[0].validation.stderr, /removed protocol/);
  assert.equal(h.calls.length, 1);
  h.calls.length = 0;
  h.failures.clear();
  const valid = await requestPreview(h, { id, enabled: false });
  assert.equal(valid.valid, true);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].params.config, valid.configs[0].config);
  assert.match(h.calls[1].params.config, /protocol rpki/);
  assert.equal((await h.store.read()).rpki[0].enabled, true);
});

test('editing an earlier RPKI source preserves declaration order in previews and writes', async t => {
  const h = await setupResourceApi(t);
  const original = (await h.service.createRpki(server())).payload.resource;
  const other = (await h.service.createRpki(server({ name: 'api_rtr_two', remote: '192.0.2.101', roa4Table: 'OTHER_ROA4', roa6Table: 'OTHER_ROA6' }))).payload.resource;
  h.calls.length = 0;
  const id = original.id;
  const label = await requestPreview(h, { id, label: '修改缓存备注' });
  assert.equal(label.valid, true);
  assert.equal(h.calls.length, 0);
  const change = await requestPreview(h, { id, remote: '192.0.2.102' });
  const response = await h.request('PUT', '/api/rpki/' + id, apply(change));
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual((await h.store.read()).rpki.map(item => item.id), [id, other.id]);
  assert.equal(h.calls.filter(call => call.method === 'bird.stage').at(-1).params.config, change.configs[0].config);
});

test("RPKI edits and deletion honor the same per-node references as the editor", async t => {
  const h = await setupResourceApi(t);
  const first = (await h.service.createRpki(server({ nodeIds: ["one"] }))).payload.resource;
  const other = (await h.service.createRpki(server({ nodeIds: ["two"] }))).payload.resource;
  await h.service.createPolicy("functions", {
    name: "second_cache", nodeIds: ["two"],
    source: "function second_cache() { return roa_check(API_ROA4, net, bgp_path.last) = ROA_VALID; }",
  });
  assert.equal((await h.service.getRpkiContext(first.id)).payload.references.length, 0);
  assert.equal((await h.service.getRpkiContext(other.id)).payload.references.length, 1);
  h.calls.length = 0;
  const edit = await requestPreview(h, { id: first.id, roa4Table: "NODE_ONE_ROA4" });
  const updated = await h.request("PUT", "/api/rpki/" + first.id, apply(edit));
  assert.equal(updated.statusCode, 200, updated.body);
  const restore = await requestPreview(h, { id: first.id, roa4Table: "API_ROA4" });
  assert.equal((await h.service.updateRpki(first.id, apply(restore))).status, 200);
  const removed = await h.request("DELETE", "/api/rpki/" + first.id);
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual((await h.store.read()).rpki, [other]);
  assert.ok(h.calls.every(call => call.nodeId === "one"));
  h.calls.length = 0;
  await assert.rejects(h.service.deleteRpki(other.id), /引用/);
  await assert.rejects(h.service.previewRpki({ id: other.id, roa4Table: "RENAMED" }), /引用/);
  assert.equal(h.calls.length, 0);
});
