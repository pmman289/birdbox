import { expect, test, type Page } from '@playwright/test';
import { reviewHeaders, deploymentReport, scopeNodes } from "./review-fixtures";
test.afterEach(async({page})=>{await page.unrouteAll({behavior:'ignoreErrors'});await page.request.post('/api/auth/logout');});
async function fixture(page:Page, options: { empty?: boolean; ipv6?: boolean; changeBeforeContext?: boolean } = {}){
 let newDefine: any;
 let saved:any, seed:any, revision=1, failure='', loseResponse=false, valid=true, hold=false, release=()=>{};let barrier=Promise.resolve();const writes:any[]=[],previews:any[]=[],errors:string[]=[];
 let peer: { id: string; address: string; asn: number; port: number };
 let changePending = options.changeBeforeContext;
 function changePeer(address = '192.0.2.39') {
   peer = { ...peer, address, asn: 64599, port: 1179 };
   revision++;
 }
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/api/dashboard**',async r=>{
   const response = await r.fetch(), d = await response.json();
   if (saved === undefined) {
     seed = structuredClone(d.inventory.sessions[0]);
     peer = d.inventory.peers.find((p:any) => p.id === seed.peerId);
     if (options.ipv6) {
       peer.address = '2001:db8::2';
       seed.localAddress = '2001:db8::1';
       seed.channels.ipv4.extendedNextHop = false;
     }
     saved = options.empty ? null : structuredClone(seed);
   }
   d.inventoryRevision = revision;
   if (newDefine) {
     d.inventory.defines.push(newDefine);
     d.cidrDefines.ipv4.push(newDefine);
   }
   d.inventory.sessions = saved ? [saved] : [];
   d.inventory.peers = d.inventory.peers.map((p:any) => p.id === peer.id ? peer : p);
   d.peers = d.peers.map((p:any) => p.id === peer.id ? { ...p, ...peer, session: saved } : { ...p, session: null });
   d.selectedPeer = d.peers.find((p:any) => p.id === d.selection.peerId) ?? null;
   await r.fulfill({response,json:d});
 });
 await page.route('**/api/nodes/*/runtime',async r=>{const response=await r.fetch(),d=await response.json();d.inventoryRevision=revision;d.sessions=saved?[saved]:[];await r.fulfill({response,json:d});});
 await page.route('**/api/nodes/health*',async r=>{const response=await r.fetch(),d=await response.json();d.inventoryRevision=revision;await r.fulfill({response,json:d});});
 await page.route('**/api/sessions/editor-context*',r=>{
   if (changePending) { changePending = false; changePeer(); }
   return r.fulfill({json:{
     inventoryRevision:revision, peer, session:saved??null,
     matchesPreview:new URL(r.request().url()).searchParams.get('previewId') === 'preview' && revision > 1,
   }});
 });
 await page.route('**/api/sessions/preview',async r=>{const b=r.request().postDataJSON();previews.push(b);if(hold)await barrier;if(b.inventoryRevision!==revision)return r.fulfill({ headers: reviewHeaders(r),status:409,json:{code:'STATE_CONFLICT',error:'库存已变化，草稿已保留'}});const session={...seed,...b,id:saved?.id??'ebgp_new'};for(const k of['inventoryRevision','previewId','candidateHash','mode'])delete session[k];await r.fulfill({ headers: reviewHeaders(r),status:valid?200:422,json:{valid,inventoryRevision:revision,previewId:'preview',candidateHash:'hash',session,config:`protocol bgp ${b.protocolName} { local ${b.localAddress} as ${b.localAsn}; }`,sessionConfig:`protocol bgp ${b.protocolName} { local ${b.localAddress} as ${b.localAsn}; }`,previousConfig:'OLD',diff:'+ SERVER_REVIEWED_DIFF',validation:{ok:valid,stdout:'',stderr:valid?'':'原生预检失败'},error:valid?undefined:'原生预检失败',events:[]}});});
 await page.route('**/api/sessions/apply',async r=>{const b=r.request().postDataJSON();writes.push(b);if(failure){const code=failure;failure='';return r.fulfill({status:code==='STATE_CONFLICT'?409:500,json:{code,error:code==='STATE_CONFLICT'?'库存已变化，草稿已保留':'部署失败，已回滚'}});}saved={...seed,...b,id:saved?.id??'ebgp_new'};for(const k of['inventoryRevision','previewId','candidateHash','mode'])delete saved[k];revision++;if(loseResponse){loseResponse=false;return r.abort('connectionreset');}
   const { id, nodeId, protocolName } = saved;
   const deployment = { ...deploymentReport([nodeId]), sessions: [{ id, nodeId, protocolName }] };
   await r.fulfill({ json: {
     deployment, applied: true, inventoryRevision: revision, enabled: saved.enabled, established: false,
     session: saved, config: 'APPLIED', sessionConfig: 'APPLIED_SESSION', events: [],
   } });});
 await page.route(/\/api\/sessions\/[^/?]+$/,r=>{if(r.request().method()!=='DELETE')return r.fallback();writes.push({method:'DELETE',...r.request().postDataJSON()});const deployment = deploymentReport([saved.nodeId]); saved=null;revision++;return r.fulfill({json:{deployment,inventory:{sessions:[]},inventoryRevision:revision,events:[]}});});
 await page.goto('/');await expect(page.locator('#authTitle')).toHaveText(/^(设置管理密码|登录 Birdbox)$/);await page.locator('#authPassword').fill('playwright-admin-password');if(await page.locator('#authTitle').textContent()==='设置管理密码')await page.locator('#authConfirmation').fill('playwright-admin-password');await page.locator('#authSubmitButton').click();
 await expect(page.locator('#protocolName')).toHaveValue(options.empty ? /.+/ : 'e2e_peer');
 if (options.changeBeforeContext) await expect(page.getByRole('button',{name:'加载最新版本并对比',exact:true})).toBeVisible();
 else await expect(page.getByRole('button',{name: options.empty ? '应用会话变更' : '重新下发会话',exact:true})).toBeEnabled();
 return {writes,previews,errors,changePeer,
   async withDefine() {
     await page.route("**/api/defines/editor-context*", route => route.fulfill({
       json: { scopeNodes, inventoryRevision: revision, resource: null, references: [] },
     }));
     await page.route("**/api/defines/preview", route => {
       const body = route.request().postDataJSON();
       expect(body.nodeIds).toEqual(["local"]);
       expect(body.type).toBe("cidr4");
       const resource = { ...body, id: "new_prefix", entries: [body.entries] };
       return route.fulfill({ headers: reviewHeaders(route), json: {
         valid: true, inventoryRevision: revision, previewId: "define_preview", candidateHash: "define_hash",
         resource, references: [], changes: { added: resource.entries, removed: [], addedCount: 1, removedCount: 0 },
         configs: [{ nodeId: "local", config: "define prefix", diff: "+ define prefix", validation: { ok: true, stdout: "", stderr: "" } }],
       } });
     });
     await page.route("**/api/defines", route => {
       newDefine = route.request().postDataJSON();
       expect(newDefine.inventoryRevision).toBe(revision);
       expect(newDefine.previewId).toBe("define_preview");
       return route.fulfill({ json: { resource: newDefine, inventory: { defines: [newDefine] }, inventoryRevision: ++revision, deployment: deploymentReport(), events: [] } });
     });
   },
   fail(code='DEPLOYMENT_FAILED'){failure=code;},loseNext(){loseResponse=true;},invalid(){valid=false;},hold(){hold=true;barrier=new Promise(r=>{release=r;});},release(){hold=false;release();},remoteChange(){revision++;saved={...saved,localAsn:64599};}};
}
const local=(page:Page)=>page.locator('#sessionEditorApp [data-field=localAddress] input');
async function ready(page:Page){await expect(page.getByRole('button',{name:'预检配置',exact:true})).toBeEnabled();}
async function preflight(page:Page){await ready(page);await page.getByRole('button',{name:'预检配置',exact:true}).click();await expect(page.locator('.session-change-summary')).toContainText('SERVER_REVIEWED_DIFF');await ready(page);}
async function apply(page:Page){await ready(page);await page.getByRole('button',{name:'应用会话变更',exact:true}).click();await expect(page.getByRole('dialog',{name:'应用节点会话配置'})).toBeVisible();await page.getByRole('button',{name:'确认应用',exact:true}).click();await expect(page.getByRole('dialog',{name:'应用节点会话配置'})).not.toBeVisible();await expect(page.getByTestId('session-draft-state')).toHaveText('已保存配置');}

for (const empty of [false, true]) {
  const state = empty ? 'new' : 'saved';
  test('eBGP ' + state + ' session blocks peer-only conflicts until the latest endpoint is explicitly reviewed', async ({ page }) => {
    const h = await fixture(page, { empty, changeBeforeContext: true });
    const pair = page.locator('#sessionEditorApp .pair-summary');
    const approve = page.getByRole('button', { name: '应用会话变更', exact: true });
    const inspect = page.getByRole('button', { name: '预检配置', exact: true });
    await expect(pair).toContainText('192.0.2.2:179 · AS64513');
    await local(page).fill('192.0.2.64');
    if (empty) await page.locator('#sessionEditorApp [data-field=localAsn] input').fill('64512');
    else await expect(page.getByRole('button', { name: '移除当前会话' })).toBeDisabled();
    await expect(approve).toBeDisabled();
    await expect(inspect).toBeDisabled();
    await page.getByRole('button', { name: '加载最新版本并对比' }).click();
    const review = page.getByRole('region', { name: 'eBGP 冲突对比' });
    await expect(review).toContainText('库存版本 1');
    await expect(review).toContainText('库存版本 2');
    await expect(review).toContainText('192.0.2.2:179 · AS64513');
    await expect(review).toContainText('192.0.2.39:1179 · AS64599');
    await expect(pair).toContainText('192.0.2.2:179 · AS64513');
    await expect(approve).toBeDisabled();
    expect(h.previews).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
    await review.getByRole('button', { name: '保留草稿，重新预检' }).click();
    await expect(pair).toContainText('192.0.2.39:1179 · AS64599');
    await expect(local(page)).toHaveValue('192.0.2.64');
    await expect.poll(() => h.previews.length).toBeGreaterThan(0);
    expect(h.previews.every(p => p.inventoryRevision === 2)).toBe(true);
    await ready(page);
    await approve.click();
    const dialog = page.getByRole('dialog', { name: '应用节点会话配置' });
    await expect(dialog).toContainText('192.0.2.39:1179 · AS64599');
    await expect(dialog).not.toContainText('192.0.2.2:179');
    await dialog.getByRole('button', { name: '确认应用' }).click();
    await expect(page.getByTestId('session-draft-state')).toHaveText('已保存配置');
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]).toMatchObject({ inventoryRevision: 2, localAddress: '192.0.2.64' });
    expect(h.errors).toEqual([]);
  });

  test('eBGP ' + state + ' IPv6 peer derives IPv4 Extended Next Hop without marking a draft', async ({ page }) => {
    const h = await fixture(page, { empty, ipv6: true });
    const v4 = page.locator('#sessionEditorApp [data-family=ipv4]');
    await v4.locator('.channel-advanced-settings summary').click();
    const automatic = v4.getByRole('checkbox', { name: 'Extended Next Hop · 自动', exact: true });
    await expect(automatic).toBeChecked();
    await expect(automatic).toBeDisabled();
    await expect(v4.getByRole('checkbox', { name: 'Require Extended Next Hop' })).toBeEnabled();
    await expect(page.getByTestId('session-draft-state')).toHaveText(empty ? '尚未配置' : '已保存配置');
    await page.locator('#resourceWorkspaceTab').click();
    await expect(page.locator('#resourceWorkspace')).toBeVisible();
    expect(h.writes).toHaveLength(0);
    expect(h.errors).toEqual([]);
  });
}

test('eBGP refresh during comparison rejects the older snapshot and preserves typed fields', async ({ page }) => {
  const h = await fixture(page, { changeBeforeContext: true });
  const compare = page.getByRole('button', { name: '加载最新版本并对比' });
  const review = page.getByRole('region', { name: 'eBGP 冲突对比' });
  await local(page).fill('192.0.2.72');
  await compare.click();
  await expect(review).toContainText('192.0.2.39:1179');
  h.changePeer('192.0.2.44');
  await page.locator('#refreshButton').click();
  await expect(page.locator('#refreshButton')).toBeEnabled();
  await review.getByRole('button', { name: '保留草稿，重新预检' }).click();
  await expect(review).toHaveCount(0);
  await expect(page.getByRole('button', { name: '应用会话变更', exact: true })).toBeDisabled();
  await expect(local(page)).toHaveValue('192.0.2.72');
  expect(h.previews).toHaveLength(0);
  await compare.click();
  await expect(review).toContainText('192.0.2.44:1179');
  await review.getByRole('button', { name: '采用最新配置' }).click();
  await expect(local(page)).toHaveValue('192.0.2.1');
  await expect.poll(() => h.previews.at(-1)?.inventoryRevision).toBe(3);
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test('eBGP runtime revision change revokes an open approval even when the session is unchanged', async ({ page }) => {
  const h = await fixture(page);
  await local(page).fill('192.0.2.71');
  await preflight(page);
  await page.getByRole('button', { name: '应用会话变更', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '应用节点会话配置' });
  await expect(dialog).toContainText('192.0.2.2:179');
  h.changePeer();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: '加载最新版本并对比' })).toBeVisible();
  await expect(page.getByRole('button', { name: '应用会话变更', exact: true })).toBeDisabled();
  await expect(local(page)).toHaveValue('192.0.2.71');
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test('eBGP preview and refresh preserve unsaved draft; cancel switching and explicitly discard',async({page})=>{
 const h=await fixture(page);await local(page).fill('192.0.2.10');await preflight(page);await expect(page.getByTestId('session-draft-state')).toHaveText('有未应用修改');expect(h.writes).toHaveLength(0);
 await page.locator('#refreshButton').click();await expect(page.locator('#refreshButton')).toBeEnabled();await expect(local(page)).toHaveValue('192.0.2.10');
 page.once('dialog',d=>d.dismiss());await page.locator('#resourceWorkspaceTab').click();await expect(page.locator('#sessionWorkspace')).toBeVisible();await expect(local(page)).toHaveValue('192.0.2.10');
 page.once('dialog',d=>d.dismiss());await page.locator('#nodeSelect').selectOption('edge');await expect(page.locator('#nodeSelect')).toHaveValue('local');await expect(local(page)).toHaveValue('192.0.2.10');
 page.once('dialog',d=>d.accept());await page.locator('#resourceWorkspaceTab').click();await expect(page.locator('#resourceWorkspace')).toBeVisible();await page.locator('#sessionWorkspaceTab').click();await expect(local(page)).toHaveValue('192.0.2.1');expect(h.errors).toEqual([]);
});
test('eBGP reviewed apply → independent dual family → disable → remove → create',async({page})=>{
 const h=await fixture(page);await local(page).fill('192.0.2.10');await preflight(page);expect(h.writes).toHaveLength(0);await apply(page);expect(h.writes[0]).toMatchObject({mode:'apply',previewId:'preview',candidateHash:'hash',inventoryRevision:1,localAddress:'192.0.2.10'});
 await page.locator('#sessionEditorApp .afi-tab').filter({hasText:'IPv6'}).click();await page.locator('[data-family=ipv6] .channel-enable-row .compact-toggle').click();await preflight(page);await apply(page);expect(h.writes.at(-1).channels.ipv4.enabled).toBe(true);expect(h.writes.at(-1).channels.ipv6.enabled).toBe(false);
 await page.locator('.session-enabled-row').click();await preflight(page);await apply(page);expect(h.writes.at(-1).enabled).toBe(false);
 page.once('dialog',d=>d.accept());
 const remove = page.getByRole('button', { name: '移除当前会话', exact: true });
 await remove.click();
 await expect(remove).toHaveCount(0);
 expect(h.writes.at(-1)).toMatchObject({ method: 'DELETE' });
 await expect(page.getByTestId('session-draft-state')).toHaveText('尚未配置');
 await expect(page.getByRole('region', { name: 'eBGP 配置操作' })).toContainText('新建会话');
 await page.locator('#protocolName').fill('fresh_ebgp');await page.locator('#sessionEditorApp [data-field=localAsn] input').fill('64512');await local(page).fill('192.0.2.1');await preflight(page);await apply(page);expect(h.writes.at(-1).protocolName).toBe('fresh_ebgp');expect(h.errors).toEqual([]);
});
test('eBGP deployment failure retains content, conflict compares and rebases before a new reviewed apply',async({page})=>{
 const h=await fixture(page);await local(page).fill('192.0.2.19');await preflight(page);h.fail();await page.getByRole('button',{name:'应用会话变更',exact:true}).click();await page.getByRole('button',{name:'确认应用',exact:true}).click();await expect(page.locator('.session-form-error')).toContainText('部署失败');await expect(local(page)).toHaveValue('192.0.2.19');await expect(page.getByTestId('session-draft-state')).toHaveText('有未应用修改');
 h.remoteChange();await preflightConflict(page);await page.getByRole('button',{name:'加载最新版本并对比',exact:true}).click();await expect(page.getByRole('region',{name:'eBGP 冲突对比'})).toContainText('64599');await expect(local(page)).toHaveValue('192.0.2.19');await page.getByRole('button',{name:'保留草稿，重新预检',exact:true}).click();await preflight(page);expect(h.previews.at(-1).inventoryRevision).toBe(2);await apply(page);expect(h.errors).toEqual([]);
});
async function preflightConflict(page:Page){await ready(page);await page.getByRole('button',{name:'预检配置',exact:true}).click();await expect(page.getByRole('button',{name:'加载最新版本并对比',exact:true})).toBeVisible();}
test('eBGP peer workspace searches, filters and switches to mobile detail',async({page})=>{
 await fixture(page);
 const rows=page.locator('#dashboardOverviewApp .ebgp-peer-row');
 await expect(rows).not.toHaveCount(0);
 await page.locator('#ebgpPeerSearch').fill('Documentation Peer');
 await expect(rows).toHaveCount(1);
 await expect(rows.first()).toContainText('Documentation Peer With An Intentionally Long Remote Name');
 await page.locator('#ebgpConfigFilter').selectOption('configured');
 await expect(rows).toHaveCount(1);
 await page.locator('#ebgpConfigFilter').selectOption('unconfigured');
 await expect(page.locator('#dashboardOverviewApp .ebgp-list-empty')).toContainText('没有匹配');
 await page.locator('#ebgpPeerSearch').fill('');
 await page.locator('#ebgpConfigFilter').selectOption('all');
 await page.locator('#ebgpStatusFilter').selectOption('established');
 await expect(page.locator('#dashboardOverviewApp .ebgp-peer-list, #dashboardOverviewApp .ebgp-list-empty')).toHaveCount(1);
 await page.locator('#ebgpStatusFilter').selectOption('all');
 await page.setViewportSize({width:390,height:844});
 await rows.first().click();
 await expect(page.locator('#dashboardOverviewApp .ebgp-workbench')).toHaveClass(/mobile-detail-open/);
 await expect(page.locator('#dashboardOverviewApp .ebgp-peer-detail-panel')).toBeVisible();
 await page.getByRole('button',{name:/返回 Peer 列表/}).click();
 await expect(page.locator('#dashboardOverviewApp .ebgp-workbench')).not.toHaveClass(/mobile-detail-open/);
});
test('eBGP discards stale preview, rejects invalid configuration, and remains within 375/390/430px',async({page})=>{
 const h=await fixture(page);await ready(page);h.hold();await local(page).fill('192.0.2.31');await expect.poll(()=>h.previews.some(p=>p.localAddress==='192.0.2.31')).toBe(true);await local(page).fill('192.0.2.32');h.release();await expect(page.locator('#localConfig')).toContainText('192.0.2.32');await expect(page.getByTestId('session-draft-state')).toHaveText('有未应用修改');
 for(const width of[375,390,430]){await page.setViewportSize({width,height:844});const geometry=await page.locator('#sessionEditorApp').evaluate(el=>({doc:document.documentElement.scrollWidth,view:document.documentElement.clientWidth,width:el.getBoundingClientRect().width}));expect(geometry.doc).toBeLessThanOrEqual(geometry.view);expect(geometry.width).toBeLessThanOrEqual(width);await expect(page.getByRole('button',{name:'应用会话变更',exact:true})).toBeVisible();}
 h.invalid();await ready(page);await page.getByRole('button',{name:'预检配置',exact:true}).click();await expect(page.locator('.session-form-error')).toContainText('原生预检失败');await page.getByRole('button',{name:'应用会话变更',exact:true}).click();await expect(page.getByRole('dialog',{name:'应用节点会话配置'})).not.toBeVisible();expect(h.writes).toHaveLength(0);expect(h.errors).toEqual([]);
});

test('eBGP lost apply response reconciles saved server state without submitting twice',async({page})=>{
 const h=await fixture(page);
 await page.route('**/api/nodes/*/runtime', r => r.abort('connectionreset'));
 await local(page).fill('192.0.2.44');await preflight(page);h.loseNext();
 await apply(page);expect(h.writes).toHaveLength(1);await expect(local(page)).toHaveValue('192.0.2.44');await expect(page.locator('.toast-region')).toContainText('已核对保存的配置 · 修订号 2');await expect(page.locator('.toast-region')).not.toContainText('正在自动刷新');expect(h.errors).toEqual([]);
});
test('eBGP policy summaries start collapsed, preserve both directions/families and reveal invalid hidden fields',async({page})=>{
 const h=await fixture(page);const v4=page.locator('[data-family=ipv4]'),imports=v4.locator('.channel-policy-disclosure').nth(0),exports=v4.locator('.channel-policy-disclosure').nth(1);
 await expect(v4.locator('.channel-policy-disclosure[open]')).toHaveCount(0);await expect(imports.locator('summary')).toContainText('接收全部');
 await imports.locator('summary').click();await imports.locator('.policy-form-fields select').first().selectOption('none');await exports.locator('summary').click();await exports.locator('.policy-form-fields select').first().selectOption('all');await imports.locator('summary').click();await exports.locator('summary').click();
 await page.locator('#sessionEditorApp .afi-tab').filter({hasText:'IPv6'}).click();await expect(page.locator('[data-family=ipv6] .channel-policy-disclosure').first().locator('summary')).toContainText('接收全部');await preflight(page);expect(h.previews.at(-1).channels.ipv4.importPolicy.formAction).toBe('none');expect(h.previews.at(-1).channels.ipv4.exportPolicy.formAction).toBe('all');expect(h.previews.at(-1).channels.ipv6.importPolicy.formAction).toBe('all');
 await page.locator('#sessionEditorApp .afi-tab').filter({hasText:'IPv4'}).click();await expect(imports.locator('summary')).toContainText('禁止接收');await exports.locator('summary').click();await exports.locator('label').filter({hasText:'自定义'}).click();await exports.locator('summary').click();await page.locator('#sessionEditorApp .afi-tab').filter({hasText:'IPv6'}).click();await ready(page);await page.getByRole('button',{name:'预检配置',exact:true}).click();await expect(exports).toHaveAttribute('open','');await expect(v4).toBeVisible();expect(h.writes).toHaveLength(0);expect(h.errors).toEqual([]);
});
test('eBGP editor version request can be retried without discarding typed fields',async({page})=>{
 const h=await fixture(page);let failOnce=true;await page.route('**/api/sessions/editor-context*',async r=>{if(!failOnce)return r.fallback();failOnce=false;await r.fulfill({status:503,json:{error:'编辑版本服务暂时不可用'}});});
 await page.getByRole('button',{name:'重新加载已保存配置',exact:true}).click();
 await expect(page.getByRole('button',{name:'重试读取编辑版本',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'重新下发会话',exact:true})).toBeDisabled();
 await local(page).fill('192.0.2.61');
 await expect(page.getByRole('button',{name:'应用会话变更',exact:true})).toBeDisabled();
 await page.getByRole('button',{name:'重试读取编辑版本',exact:true}).click();await expect(page.getByRole('button',{name:'重试读取编辑版本',exact:true})).toHaveCount(0);await expect(local(page)).toHaveValue('192.0.2.61');expect(h.writes).toHaveLength(0);expect(h.errors).toEqual([]);
});
test('eBGP invalidated preview never appears as the saved configuration while the next preview is pending',async({page})=>{
 const h=await fixture(page);await local(page).fill('192.0.2.10');await preflight(page);await expect(page.locator('#localConfig')).toContainText('192.0.2.10');
 h.hold();await local(page).fill('192.0.2.12');await expect.poll(()=>h.previews.some(p=>p.localAddress==='192.0.2.12')).toBe(true);await expect(page.locator('#localConfig')).not.toContainText('192.0.2.10');await expect(page.locator('#localConfig')).toContainText('192.0.2.1');expect(h.writes).toHaveLength(0);h.release();await expect(page.locator('#localConfig')).toContainText('192.0.2.12');expect(h.errors).toEqual([]);
});

test('eBGP guided sections keep context and expose reviewed actions at narrow widths', async ({ page }) => {
 const h = await fixture(page);
 const workflow = page.getByRole('navigation', { name: 'eBGP 配置步骤' });
 await expect(workflow.getByRole('button')).toHaveCount(3);
 await local(page).fill('192.0.2.73');
 await workflow.getByRole('button', { name: /路由策略/ }).click();
 await expect(page.locator('[data-workflow-section=channels]')).toBeFocused();
 await expect(page.locator('[data-family=ipv4] .channel-policy-disclosure[open]')).toHaveCount(0);
 await workflow.getByRole('button', { name: /基础连接/ }).click();
 await expect(local(page)).toHaveValue('192.0.2.73');
 await preflight(page);
 await expect(workflow).toContainText('当前草稿已通过预检');
 for (const width of [375, 390, 430]) {
  await page.setViewportSize({ width, height: 844 });
  await page.locator('[data-workflow-section=channels]').scrollIntoViewIfNeeded();
  await expect(page.getByRole('region', { name: 'eBGP 配置操作' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
 }
 expect(h.writes).toHaveLength(0);
 expect(h.errors).toEqual([]);
});

test('eBGP background preflight leaves other fields clickable while preserving candidate binding', async ({ page }) => {
 const h = await fixture(page); await ready(page); h.hold();
 await local(page).fill('192.0.2.81');
 await expect.poll(() => h.previews.some(p => p.localAddress === '192.0.2.81')).toBe(true);
 await expect(page.locator('.session-preview-overlay')).toBeVisible();
 const asn = page.locator('#sessionEditorApp [data-field=localAsn] input');
 await asn.click(); await asn.fill('64520');
 await expect(asn).toHaveValue('64520');
 await expect(page.getByRole('button', { name: '应用会话变更', exact: true })).toBeDisabled();
 h.release(); await preflight(page);
 expect(h.previews.at(-1)).toMatchObject({ localAddress: '192.0.2.81', localAsn: 64520 });
 expect(h.writes).toHaveLength(0); expect(h.errors).toEqual([]);
});

test('eBGP Apply waits for a competing preflight and still requires reviewed confirmation', async ({ page }) => {
 const h = await fixture(page); await ready(page);
 await local(page).fill('192.0.2.85'); await preflight(page);
 h.hold();
 // Start a check at the click boundary, reproducing a debounce competing
 // with Apply without bypassing disabled controls or repeating the click.
 await page.getByRole('button', { name: '应用会话变更', exact: true }).evaluate(button => {
  button.addEventListener('click', () => button.closest('form')?.requestSubmit(), { capture: true, once: true });
 });
 const count = h.previews.length;
 await page.getByRole('button', { name: '应用会话变更', exact: true }).click();
 await expect.poll(() => h.previews.length).toBeGreaterThan(count);
 await expect(page.getByRole('dialog', { name: '应用节点会话配置' })).not.toBeVisible();
 expect(h.writes).toHaveLength(0); h.release();
 await expect(page.getByRole('dialog', { name: '应用节点会话配置' })).toBeVisible();
 await page.getByRole('button', { name: '确认应用', exact: true }).click();
 await expect(page.getByTestId('session-draft-state')).toHaveText('已保存配置');
 expect(h.writes).toHaveLength(1);
 expect(h.writes[0]).toMatchObject({ localAddress: '192.0.2.85', previewId: 'preview', candidateHash: 'hash' });
 expect(h.errors).toEqual([]);
});

test('refresh after another operator deletes a new-session Peer preserves the draft and never retargets it', async ({ page }) => {
  const h = await fixture(page, { empty: true });
  const field = page.locator('#protocolName');
  await field.fill('local_unpublished');
  await expect(page.getByTestId('session-draft-state')).toHaveText('有未应用修改');
  const replacement = { id: 'other_peer', nodeId: 'local', address: '192.0.2.240', name: '另一个远端', asn: 64529, port: 179 };
  await page.route('**/api/dashboard**', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.inventoryRevision = 2;
    data.inventory.peers = [replacement];
    data.inventory.sessions = [];
    data.selection.peerId = replacement.id;
    data.selectedPeer = { ...replacement, session: null, protocol: null };
    data.peers = [data.selectedPeer];
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/sessions/editor-context**', async route => {
    await route.fulfill({ json: { peer: replacement, session: null, inventoryRevision: 2 } });
  });
  await page.locator('#refreshButton').click();
  await expect(page.locator('.dashboard-alert')).toContainText('当前 Peer 已移除');
  await expect(field).toHaveValue('local_unpublished');
  await expect(page.locator('.session-section .session-target')).toContainText('Documentation Peer');
  const applyButton = page.getByRole('button', { name: '应用会话变更', exact: true });
  await expect(applyButton).toBeDisabled();
  await page.locator('#auditWorkspaceTab').click();
  await expect(page.locator('#auditWorkspace')).toBeVisible();
  await page.locator('#sessionWorkspaceTab').click();
  await expect(field).toHaveValue('local_unpublished');
  await expect(applyButton).toBeDisabled();
  const discard = page.getByRole('button', { name: '放弃草稿并刷新' });
  page.once('dialog', dialog => dialog.dismiss());
  await discard.click();
  await expect(field).toHaveValue('local_unpublished');
  page.once('dialog', dialog => dialog.accept());
  await discard.click();
  await expect(page.locator('.session-section .session-target')).toContainText('另一个远端');
  await expect(field).not.toHaveValue('local_unpublished');
  await expect(page.getByTestId('session-draft-state')).toHaveText('尚未配置');
  expect(h.writes).toEqual([]);
  expect(h.errors).toEqual([]);
});

test('a rejected eBGP preflight identifies the BIRD line and a read-only audit visit preserves the in-progress edit', async ({ page }) => {
  const h = await fixture(page);
  const diagnostic = 'line 42: syntax error near ipv6';
  let rejectCheck = true;
  await page.route('**/api/sessions/preview', route => !rejectCheck ? route.fallback() : route.fulfill({ headers: reviewHeaders(route),
    status: 422, json: { valid: false, validation: { ok: false, stderr: diagnostic, stdout: '' } },
  }));
  await local(page).fill('192.0.2.65');
  await ready(page);
  await page.getByRole('button', { name: '预检配置', exact: true }).click();
  await expect(page.locator('.session-form-error')).toContainText(diagnostic);
  await page.locator('#auditWorkspaceTab').click();
  await expect(page.locator('#auditWorkspace')).toBeVisible();
  await page.locator('#sessionWorkspaceTab').click();
  await expect(local(page)).toHaveValue('192.0.2.65');
  await expect(page.getByTestId('session-draft-state')).toHaveText('有未应用修改');
  rejectCheck = false;
  await page.route('**/api/sessions/apply', route => route.fulfill({ status: 422, json: {
    valid: false, error: '配置预检失败', validation: { ok: false, stderr: '', stdout: 'line 53: unknown community' },
  } }));
  await ready(page);
  await page.getByRole('button', { name: '应用会话变更', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '应用节点会话配置' });
  await expect(dialog.locator('.session-target')).toContainText('E2E Router');
  await expect(dialog.locator('.session-target')).toContainText('e2e_peer');
  await expect(dialog).toContainText('Documentation Peer');
  await dialog.getByRole('button', { name: '确认应用' }).click();
  await expect(page.locator('.session-form-error')).toContainText('line 53');
  await expect(local(page)).toHaveValue('192.0.2.65');
  expect(h.errors).toEqual([]);
});

test('eBGP distinguishes resync from a local port change and cancellation never writes', async ({ page }) => {
  const h = await fixture(page);
  const dialog = page.getByRole("dialog", { name: "应用节点会话配置" });
  await page.getByRole("button", { name: "重新下发会话" }).click();
  await expect(dialog).toContainText("表单未改");
  await expect(dialog).toContainText("未核实节点运行态");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  const port = page.locator("#session-localPort");
  const before = await port.inputValue();
  await port.fill("7179");
  await page.getByRole("button", { name: "应用会话变更" }).click();
  const list = dialog.getByRole("region", { name: "会话变更摘要" });
  await expect(list).toContainText(before + " → 7179");
  await expect(list).not.toContainText("导出范围扩大");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await port.fill(before);
  await expect(page.getByRole("button", { name: "重新下发会话" })).toBeVisible();
  expect(h.writes).toHaveLength(0);
});

test('mobile notifications leave navigation clickable while preserving the eBGP draft', async ({ page }) => {
  const h = await fixture(page);
  await local(page).fill("192.0.2.88");
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 760 });
    await page.evaluate(w => {
      window.scrollTo({ top: 0, behavior: "instant" });
      for (const type of ["success", "error"]) window.dispatchEvent(new CustomEvent("birdbox:toast",
        { detail: { type, message: "通知 " + type + w } }));
    }, width);
    const refresh = page.locator("#refreshButton");
    await expect(page.locator("#toastRegion").getByRole("alert").last()).toBeVisible();
    await expect(refresh).toBeEnabled();
    const hit = await refresh.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    });
    expect(hit).toBe(true);
    const read = page.waitForRequest(r => r.url().includes("/api/dashboard"));
    await refresh.click();
    await read;
    await expect(refresh).toBeEnabled();
    await expect(local(page)).toHaveValue("192.0.2.88");
    await expect(page.locator("#toastRegion")).toContainText("通知 error" + width);
    await page.locator("#toastRegion").getByRole("button", { name: "关闭通知" }).last().click();
  }
  expect(h.writes).toHaveLength(0);
});

test("eBGP 新建 Define 后保留两次往返的会话草稿，手动选用才生成新版本预检", async ({ page }) => {
  const h = await fixture(page);
  await h.withDefine();
  await page.locator("#protocolName").fill("draft_peer");
  const asn = page.locator("#sessionEditorApp [data-field=localAsn] input");
  await asn.fill("64534");
  await page.locator("#session-localPort").fill("3179");
  const v4 = page.locator("#ebgp-ipv4");
  const imports = v4.locator(".channel-policy-disclosure").nth(0);
  await imports.locator("summary").click();
  await imports.locator(".policy-form-fields select").first().selectOption("none");
  await preflight(page);
  const exports = v4.locator(".channel-policy-disclosure").nth(1);
  await exports.locator("summary").click();
  await exports.locator(".policy-form-fields select").first().selectOption("cidr");
  const original = await exports.locator('[id$="-exportDefineId"]').inputValue();
  for (let i = 0; i < 2; i++) {
    await exports.getByRole("button", { name: /管理 Define/ }).click();
    await page.getByRole("button", { name: "返回会话草稿" }).click();
    await expect(page.locator("#protocolName")).toHaveValue("draft_peer");
    await expect(asn).toHaveValue("64534");
    await expect(page.locator("#session-localPort")).toHaveValue("3179");
    await expect(imports.locator("summary")).toContainText("禁止接收");
    await expect(exports.locator(".policy-form-fields select").first()).toHaveValue("cidr");
  }
  await ready(page);
  await exports.getByRole("button", { name: "新建 Define" }).click();
  const editor = page.locator("#policyResourceDialog");
  await expect(editor).toHaveCount(1);
  await expect(editor).toContainText("请手动选择");
  await editor.locator("#policyResourceLabel").fill("新网段");
  await editor.locator("#policyResourceSource").fill("192.0.2.0/24");
  await editor.locator("#savePolicyResourceButton").click();
  await expect(editor.locator("#savePolicyResourceButton")).toHaveText("确认应用");
  page.once("dialog", dialog => dialog.accept());
  await editor.locator("#savePolicyResourceButton").click();
  await expect(editor).not.toBeVisible();
  const select = exports.locator('[id$="-exportDefineId"]');
  await expect(select).toContainText("新网段");
  await expect(select).toHaveValue(original);
  await expect(page.locator(".session-change-summary").filter({ hasText: "SERVER_REVIEWED_DIFF" })).toHaveCount(0);
  await select.selectOption("new_prefix");
  await preflight(page);
  expect(h.previews.at(-1)).toMatchObject({
    inventoryRevision: 2, protocolName: "draft_peer", localAsn: 64534, localPort: 3179,
    channels: { ipv4: { importPolicy: { formAction: "none" }, exportDefineId: "new_prefix" } },
  });
  expect(h.writes).toEqual([]);
  expect(h.errors).toEqual([]);
});
