import { expect, test, type Page } from '@playwright/test';
import { deploymentReport, reviewHeaders } from "./review-fixtures";
import type { BgpSession, IbgpAdjacency, IbgpMember } from '../../packages/contracts/src/inventory';
import { defaultBgpOptions, defaultChannel } from '../../apps/web/src/sessions/session-draft';
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });
async function fixture(page: Page, disconnectedMember = false, chain = false) {
  let revision = 1, failure = '', held = false, release = () => {}, barrier = Promise.resolve();
  let inventory: any, saved: any = { id: 'core', name: 'Core', asn: 64512, members: [{ nodeId: 'local', address: '192.0.2.1' }, { nodeId: 'edge', address: '192.0.2.22' }], adjacencies: [{ id: 'pair', leftNodeId: 'local', rightNodeId: 'edge', leftSessionId: 'left', rightSessionId: 'right', enabled: true }], layout: {} };
  let sessions: any[] = saved.members.map((m: any, i: number) => ({ id: i ? 'right' : 'left', nodeId: m.nodeId, peerId: `pair_peer_${i ? 'right' : 'left'}`, protocolName: `core_${i}`, localAddress: m.address, localAsn: 64512, localPort: 179, enabled: true, sessionType: 'ibgp', bgp: { ...defaultBgpOptions(), connectionMode: 'multihop' }, channels: { ipv4: defaultChannel(), ipv6: defaultChannel() }, managedBy: { kind: 'ibgp-domain', domainId: 'core', adjacencyId: 'pair' } }));
  if (disconnectedMember) saved.members.push({ nodeId: 'spare', address: '192.0.2.33' });
  if (chain) {
    saved.members.push({ nodeId: 'third', address: '192.0.2.44' });
    saved.adjacencies.push({ id: 'bc', leftNodeId: 'edge', rightNodeId: 'third', leftSessionId: 'edge_bc', rightSessionId: 'third_bc', enabled: true });
    for (const [nodeId, localAddress] of [['edge', '192.0.2.22'], ['third', '192.0.2.44']]) {
      sessions.push({ ...sessions[0], id: nodeId + '_bc', nodeId, localAddress, protocolName: nodeId + '_to_bc',
        peerId: nodeId + '_peer_bc', managedBy: { ...sessions[0].managedBy, adjacencyId: 'bc' } });
    }
  }
  const writes: any[] = [], previews: any[] = [], errors: string[] = [];
  let previousReview: Record<string, unknown> | undefined;
  let incompleteReceipt = false, sameConfig = false;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/api/ibgp-domains**', async r => {
    const method = r.request().method(), url = r.request().url();
    if (method === 'GET') {
      if (!inventory) {
        const response = await r.fetch();
        inventory = (await response.json()).inventory;
        if (disconnectedMember) inventory.nodes.push({ ...inventory.nodes[0], id: 'spare', name: 'Spare Router', routerId: '192.0.2.33' });
        if (chain) inventory.nodes.push({ ...inventory.nodes[0], id: 'third', name: 'Third Router', routerId: '192.0.2.44' });
      }
      const previewId = new URL(url).searchParams.get('previewId');
      const cards = saved ? { ...saved, members: [...saved.members] } : null;
      if (cards) for (const node of inventory.nodes) {
        if (!cards.members.some((m: IbgpMember) => m.nodeId === node.id)) cards.members.push({ nodeId: node.id, address: node.igpAddress ?? node.routerId });
      }
      return r.fulfill({ json: { ...(previewId ? { matchesPreview: previewId === 'reviewed' && revision > 1 } : {}), domains: cards ? [cards] : [], inventoryRevision: revision, inventory: { ...inventory, sessions: incompleteReceipt ? sessions.slice(1) : sessions, ibgpDomains: saved ? [saved] : [] } } });
    }
    const b = r.request().postDataJSON() ?? {};
    if (url.endsWith('/preview')) {
      previews.push(b); const fail = failure === 'OLD_PREVIEW' && held;
      if (held) await barrier;
      if (fail) return r.fulfill({ status: 502, json: { error: '旧域检查失败' } });
      if (b.inventoryRevision !== revision) return r.fulfill({ status: 409, json: { error: '库存已变化', code: 'STATE_CONFLICT' } });
      const domain = { ...b, id: b.id || 'new_core' }; for (const key of ['inventoryRevision', 'sessionUpdates']) delete domain[key];
      const updates: BgpSession[] = b.sessionUpdates ?? [];
      const pairs: IbgpAdjacency[] = domain.adjacencies;
      const normalized = updates.map(session => ({
        ...session, localAsn: domain.asn,
        enabled: pairs.find(edge => edge.id === session.managedBy?.adjacencyId)?.enabled ?? true,
        managedBy: { ...session.managedBy, domainId: domain.id },
      }));
      const before: IbgpMember[] = b.id === saved?.id ? saved.members : [];
      const previousSessions: BgpSession[] = b.id === saved?.id ? sessions : [];
      const affectedNodeIds = sameConfig ? [] : [...new Set([...previousSessions, ...normalized].map(session => session.nodeId))];
      const unchangedNodeIds = [...new Set([...before, ...domain.members].map(m => m.nodeId))]
        .filter(id => !affectedNodeIds.includes(id));
      const validation = { ok: true, stdout: '', stderr: '' };
      const sides = normalized.map(session => ({
        side: pairs.some(edge => edge.leftSessionId === session.id) ? 'left' : 'right',
        nodeId: session.nodeId, nodeName: session.nodeId, session, validation,
        config: session.enabled ? `protocol bgp ${session.protocolName} {}` : '',
      }));
      const configs = affectedNodeIds.map(nodeId => ({
        nodeId, nodeName: nodeId, checked: true, previousConfig: '# previous', diff: '+ REVIEWED_DIFF', validation,
        config: ['# reviewed', ...sides.filter(side => side.nodeId === nodeId).map(side => side.config)].join('\n'),
      }));
      const result = {
        valid: true, domain, sessions: normalized, affectedNodeIds, unchangedNodeIds, inventoryRevision: revision,
        previewId: 'reviewed', candidateHash: 'hash', configs, sides,
      };
      if (failure === 'REPLAY') return r.fulfill({ headers: reviewHeaders(r), json: previousReview });
      previousReview = result;
      return r.fulfill({ headers: reviewHeaders(r), json: result });
    }
    if (url.endsWith('/layout')) {
      saved.layout = { ...saved.layout, ...b.layout };
      return r.fulfill({ json: { domain: saved, inventoryRevision: revision } });
    }
    writes.push({ method, ...b });
    if (failure === 'DEPLOYMENT_FAILED') { failure = ''; return r.fulfill({ status: 500, json: { error: '部署失败，已回滚' } }); }
    if (b.inventoryRevision !== revision) return r.fulfill({ status: 409, json: { error: '库存已变化', code: 'STATE_CONFLICT' } });
    if (method === 'DELETE') { saved = null; sessions = []; }
    else { saved = { ...b }; sessions = b.sessionUpdates; for (const key of ['sessionUpdates', 'mode', 'inventoryRevision', 'previewId', 'candidateHash']) delete saved[key]; }
    revision++;
    if (failure === 'LOST_RESPONSE') { failure = ''; return r.abort('connectionreset'); }
    return r.fulfill({ json: { domain: saved, inventoryRevision: revision, inventory: { ...inventory, sessions: incompleteReceipt ? sessions.slice(1) : sessions, ibgpDomains: saved ? [saved] : [] }, deployment: deploymentReport(['local', 'edge']) } });
  });
  await page.goto('/'); await expect(page.locator('#authTitle')).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.locator('#authPassword').fill('playwright-admin-password'); if (await page.locator('#authTitle').textContent() === '设置管理密码') await page.locator('#authConfirmation').fill('playwright-admin-password');
  await page.locator('#authSubmitButton').click(); await expect(page.locator('#appMain')).toBeVisible(); await page.locator('#ibgpWorkspaceTab').click(); await expect(page.locator('#ibgpName')).toHaveValue('Core');
  return { writes, previews, errors,
    sameConfig() { sameConfig = true; },
    replay() { failure = 'REPLAY'; },
    truncateReceipt() { incompleteReceipt = true; },
    onboardNode() {
      revision++;
      inventory.nodes.push({ ...inventory.nodes[0], id: 'spare', name: 'New Router', routerId: '192.0.2.33', igpAddress: '10.0.0.33' });
      // A newly managed router is a canvas candidate until explicitly connected.
    },
    changeBothEnds() {
      revision++;
      saved.asn = 64515;
      saved.adjacencies[0].enabled = false;
      sessions[0].protocolName = 'remote_left';
      sessions[1].localPort = 5179;
      sessions[1].bgp.password = 'PRIVATE_REMOTE';
      sessions[1].bgp.raw = 'password "PRIVATE_SOURCE"';
    },
    loseResponse() { failure = 'LOST_RESPONSE'; }, remoteChange() { revision++; saved.name = 'Remote Core'; }, fail() { failure = 'DEPLOYMENT_FAILED'; }, holdError() { held = true; failure = 'OLD_PREVIEW'; barrier = new Promise(r => { release = r; }); }, release() { held = false; failure = ''; release(); } };
}
const protocol = (page: Page, side = 0) => page.locator('.ibgp-side-editor').nth(side).locator('input[pattern]').first();
async function review(page: Page) {
  const button = page.getByRole('button', { name: /^保存域/ }).last(); await expect(button).toBeEnabled(); await button.click();
  await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(确认应用|重新下发|仅保存域信息)/ })).toBeEnabled();
}
async function apply(page: Page) {
  await page.getByRole('button', { name: /^(确认应用|重新下发|仅保存域信息)/ }).click();
  await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).not.toBeVisible();
}
test('iBGP reviewed apply preserves independent endpoints and empty-domain create/remove flow', async ({ page }) => {
  const h = await fixture(page); await expect(page.locator('.ibgp-side-editor').nth(1)).not.toBeVisible(); await protocol(page).fill('left_custom'); await page.getByRole('button', { name: '同时查看双端', exact: true }).click(); await protocol(page, 1).fill('right_custom');
  await page.locator('.ibgp-side-editor').nth(0).locator('input[type=number]').first().fill('1179'); await page.locator('.ibgp-side-editor').nth(1).locator('input[type=number]').first().fill('2179');
  await page.waitForTimeout(800); expect(h.previews).toHaveLength(0);
  await review(page); await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toContainText('受影响节点 2'); await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toContainText('local'); await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toContainText('edge'); expect(h.writes).toHaveLength(0); await apply(page);
  expect(h.writes[0]).toMatchObject({ mode: 'apply', inventoryRevision: 1, previewId: 'reviewed', candidateHash: 'hash' }); expect(h.writes[0].sessionUpdates.map((s: any) => [s.protocolName, s.localPort])).toEqual([['left_custom', 1179], ['right_custom', 2179]]);
  await expect(protocol(page)).toHaveValue('left_custom'); await page.getByRole('button', { name: '新建域', exact: true }).click(); await page.locator('#ibgpName').fill('Empty Core'); await review(page); await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toContainText('未检测到节点配置变化'); await apply(page); expect(h.writes.at(-1).adjacencies).toEqual([]);
  await page.locator('#ibgpName').fill('Unsaved Empty'); page.once('dialog', d => d.dismiss()); await page.getByRole('combobox', { name: '选择 iBGP 域', exact: true }).selectOption('core'); await expect(page.getByRole('combobox', { name: '选择 iBGP 域', exact: true })).toHaveValue('new_core'); await expect(page.locator('#ibgpName')).toHaveValue('Unsaved Empty');
  page.once('dialog', d => d.accept()); await page.locator('.ibgp-toolbar').getByRole('button', { name: '删除', exact: true }).click(); await expect(page.locator('#ibgpName')).toHaveValue('Core'); expect(h.writes.at(-1).method).toBe('DELETE'); expect(h.errors).toEqual([]);
});
test('iBGP deployment failure and CAS keep draft, compare/rebase then reviewed retry', async ({ page }) => {
  const h = await fixture(page); await protocol(page).fill('retry_draft'); await review(page); h.fail(); await apply(page); await expect(page.locator('.ibgp-workspace')).toContainText('部署失败，已回滚'); await expect(protocol(page)).toHaveValue('retry_draft');
  h.remoteChange(); await page.getByRole('button', { name: /^保存域/ }).last().click(); await expect(page.getByRole('button', { name: '加载最新版本并对比', exact: true })).toBeVisible(); await page.getByRole('button', { name: '加载最新版本并对比', exact: true }).click(); await expect(page.locator('.ibgp-workspace')).toContainText('Remote Core'); await page.getByRole('button', { name: '保留本地草稿并重新预检', exact: true }).click(); await expect(protocol(page)).toHaveValue('retry_draft'); await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toBeVisible(); await apply(page); expect(h.writes.at(-1).inventoryRevision).toBe(2); expect(h.errors).toEqual([]);
});
test('iBGP rejects stale domain preview errors and guards workspace switch without losing draft', async ({ page }) => {
  const h = await fixture(page); h.holdError(); await protocol(page).fill('old_pending'); await page.getByRole('button', { name: /^保存域/ }).last().click(); await expect.poll(() => h.previews.at(-1)?.sessionUpdates?.[0]?.protocolName).toBe('old_pending');
  await page.getByRole('button', { name: '取消预检', exact: true }).click(); page.once('dialog', d => d.accept()); await page.getByRole('button', { name: '新建域', exact: true }).click(); h.release(); await expect(page.locator('#ibgpName')).toHaveValue('新 iBGP 域'); await review(page); await expect(page.locator('.ibgp-workspace')).not.toContainText('旧域检查失败'); await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.locator('#ibgpName').fill('Keep New'); page.once('dialog', d => d.dismiss()); await page.locator('#resourceWorkspaceTab').click(); await expect(page.locator('#ibgpWorkspace')).toBeVisible(); await expect(page.locator('#ibgpName')).toHaveValue('Keep New'); expect(h.errors).toEqual([]);
});
test('iBGP reviewed diff and dual-end editors fit 375/390/430px', async ({ page }) => {
  const h = await fixture(page); await review(page);
 await expect(page.getByRole('button', { name: '移除连接', exact: true })).toBeVisible();
 await expect(page.locator('.ibgp-connection-selection-flow')).toHaveCount(0);
  for (const width of [375, 390, 430]) { await page.setViewportSize({ width, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false); await expect(page.getByRole('button', { name: /^重新下发/ })).toBeVisible(); }
  expect(h.errors).toEqual([]);
});

test('iBGP single endpoint navigation preserves independent drafts and collapsed policies through review', async ({ page }) => {
 const h = await fixture(page);
 const sides = page.locator('.ibgp-side-editor');
 await expect(sides.nth(0)).toBeVisible(); await expect(sides.nth(1)).not.toBeVisible();
 await expect(page.locator('.ibgp-preview-section[open]')).toHaveCount(0);
 await expect(sides.first().locator('.channel-policy-disclosure[open]')).toHaveCount(0);
 await protocol(page).fill('guided_left');
 const direction = sides.first().locator('[data-family=ipv4] .channel-policy-disclosure').first();
 await direction.locator('summary').click();
 await direction.locator('.policy-form-fields select').first().selectOption('none');
 await page.getByRole('group', { name: '选择编辑端点' }).getByRole('button').nth(1).click();
 await expect(sides.nth(0)).not.toBeVisible(); await expect(sides.nth(1)).toBeVisible();
 await protocol(page, 1).fill('guided_right');
 await expect(sides.nth(1).locator('[data-family=ipv4] .channel-policy-disclosure').first().locator('summary')).toContainText('接收全部');
 await page.getByRole('group', { name: '选择编辑端点' }).getByRole('button').first().click();
 await expect(protocol(page)).toHaveValue('guided_left');
 await expect(direction.locator('summary')).toContainText('禁止接收');
 await page.getByRole('navigation', { name: 'iBGP 配置步骤' }).getByRole('button', { name: /预检与应用/ }).click();
 await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toBeVisible();
 await expect(page.getByRole('dialog', { name: '保存前预检', exact: true })).toContainText('受影响节点 2');
 expect(h.writes).toHaveLength(0);
 expect(h.previews.at(-1).sessionUpdates.map((s: any) => s.protocolName)).toEqual(['guided_left', 'guided_right']);
 await apply(page); expect(h.writes).toHaveLength(1);
 expect(h.writes[0].sessionUpdates[0].channels.ipv4.importPolicy.formAction).toBe('none');
 expect(h.writes[0].sessionUpdates[1].channels.ipv4.importPolicy.formAction).toBe('all');
 expect(h.errors).toEqual([]);
});

test('iBGP selecting a disconnected member clears the previous pair without changing its draft', async ({ page }) => {
 const h = await fixture(page, true);
 await protocol(page).fill('keep_existing_pair');
 await page.locator('.ibgp-node').filter({ hasText: 'Spare Router' }).click();
 await expect(page.locator('.ibgp-pair-workspace')).toHaveCount(0);
 await expect(page.locator('.ibgp-connection-panel')).toContainText('在拓扑中依次选择端点 A 和端点 B');
 await page.locator('.ibgp-node').filter({ hasText: 'E2E Router' }).click();
 await expect(protocol(page)).toHaveValue('keep_existing_pair');
 await review(page); expect(h.previews.at(-1).adjacencies).toHaveLength(1);
 expect(h.writes).toHaveLength(0); expect(h.errors).toEqual([]);
});

test('iBGP drag follows the pointer, cancels cleanly and only patches the moved node', async ({ page }) => {
  const h = await fixture(page);
  const patches: Record<string, unknown>[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && request.url().endsWith('/layout')) patches.push(request.postDataJSON().layout);
  });
  const card = page.locator('.ibgp-node').filter({ hasText: 'E2E Router' });
  const line = page.locator('.ibgp-edges line').first();
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  const box = await card.boundingBox();
  if (!box) throw new Error('missing iBGP node');
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  const edgeBefore = await line.evaluate(el => [Number(el.getAttribute('x1')), Number(el.getAttribute('y1'))]);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 24, startY + 23, { steps: 4 });
  await card.dispatchEvent('pointercancel', { pointerId: 1, bubbles: true });
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox())?.x).toBe(box.x);
  expect(patches).toHaveLength(0);

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 35, startY + 25, { steps: 5 });
  const patch = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/layout'));
  await page.mouse.up();
  expect((await patch).ok()).toBe(true);
  await expect(page.getByRole('button', { name: '保存位置' })).toBeEnabled();
  expect(patches).toHaveLength(1);
  expect(Object.keys(patches[0]!)).toEqual(['local']);
  const after = await card.boundingBox();
  expect(Math.abs(after!.x - box.x - 35)).toBeLessThan(1);
  expect(Math.abs(after!.y - box.y - 25)).toBeLessThan(1);
  const edgeAfter = await line.evaluate(el => [Number(el.getAttribute('x1')), Number(el.getAttribute('y1'))]);
  expect(Math.abs(edgeAfter[0]! - edgeBefore[0]! - 35)).toBeLessThan(1);
  expect(Math.abs(edgeAfter[1]! - edgeBefore[1]! - 25)).toBeLessThan(1);
  const storedPosition = await card.evaluate(el => [el.style.left, el.style.top]);
  expect(h.writes).toHaveLength(0);
  expect(h.previews).toHaveLength(0);
  await page.reload();
  await page.locator('#ibgpWorkspaceTab').click();
  await expect(card).toBeVisible();
  await expect.poll(() => card.evaluate(el => [el.style.left, el.style.top])).toEqual(storedPosition);
  expect(h.errors).toEqual([]);
});

test("iBGP reconciles a new domain and deletion after lost acknowledgements without repeating either write", async ({ page }) => {
  const h = await fixture(page);
  await page.getByRole("button", { name: "新建域", exact: true }).click();
  await page.locator("#ibgpName").fill("Recovered Core");
  await review(page);
  h.loseResponse();
  await apply(page);
  await expect(page.locator("#toastRegion")).toContainText("已确认服务端 iBGP 配置与预检一致");
  await expect(page.getByRole("combobox", { name: "选择 iBGP 域", exact: true })).toHaveValue("new_core");
  await expect(page.locator("#ibgpName")).toHaveValue("Recovered Core");
  await expect(page.locator(".ibgp-workspace .form-error")).toHaveCount(0);
  h.loseResponse();
  page.once("dialog", dialog => dialog.accept());
  await page.locator(".ibgp-toolbar").getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.locator("#toastRegion")).toContainText("已确认服务端不再包含该 iBGP 域");
  await expect(page.locator("#ibgpName")).not.toHaveValue("Recovered Core");
  expect(h.writes.map(write => write.method)).toEqual(["POST", "DELETE"]);
  expect(h.errors).toEqual([]);
});

test('iBGP refreshes an existing domain on return and never polls disconnected cards', async ({ page }) => {
  const reads: string[] = [];
  page.on('request', request => {
    const match = new URL(request.url()).pathname.match(/^\/api\/nodes\/([^/]+)\/runtime$/);
    if (match) reads.push(match[1]!);
  });
  const h = await fixture(page);
  await expect(page.locator('.ibgp-node')).toHaveCount(2);
  await page.locator('#resourceWorkspaceTab').click();
  h.onboardNode();
  reads.length = 0;
  await page.locator('#ibgpWorkspaceTab').click();
  const spare = page.locator('.ibgp-node').filter({ hasText: 'New Router' });
  await expect(spare).toContainText('10.0.0.33');
  await expect.poll(() => reads.includes('edge')).toBe(true);
  expect(reads).not.toContain('spare');
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await page.locator('.ibgp-node').filter({ hasText: 'E2E Router' }).click();
  await spare.click();
  await expect(page.locator('.ibgp-pair-status .ibgp-status')).toHaveCount(2);
  await expect(page.locator('.ibgp-pair-status .ibgp-status')).toHaveText([/尚未应用/, /尚未应用/]);
  await expect(page.getByRole('button', { name: '刷新双端状态' })).toBeDisabled();
  expect(reads).not.toContain('spare');
  await review(page);
  expect(h.previews.at(-1)).toMatchObject({ inventoryRevision: 2, adjacencies: [
    { id: 'pair' }, { leftNodeId: 'local', rightNodeId: 'spare' },
  ] });
  expect(h.writes).toHaveLength(0);
  expect(reads).not.toContain('spare');
  reads.length = 0;
  await apply(page);
  await expect.poll(() => reads.includes('spare')).toBe(true);
  await expect.poll(() => reads.includes('local')).toBe(true);
  await expect(page.locator('.ibgp-pair-status')).toContainText('New Router');
  await expect(page.locator('.ibgp-pair-status')).not.toContainText('尚未应用');
  expect(h.writes).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test('iBGP keeps edits and the original revision on return after another inventory change', async ({ page }) => {
  const h = await fixture(page);
  await protocol(page).fill('keep_draft');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#resourceWorkspaceTab').click();
  h.onboardNode();
  await page.locator('#ibgpWorkspaceTab').click();
  await expect(protocol(page)).toHaveValue('keep_draft');
  await page.getByRole('button', { name: /^保存域/ }).last().click();
  await expect(page.getByRole('button', { name: '加载最新版本并对比' })).toBeVisible();
  await page.getByRole('button', { name: '加载最新版本并对比' }).click();
  await page.getByRole('button', { name: '保留本地草稿并重新预检' }).click();
  await expect(page.getByRole('button', { name: /^确认应用/ })).toBeEnabled();
  await page.getByRole('dialog', { name: '保存前预检' }).getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.locator('.ibgp-node')).toHaveCount(3);
  await expect(protocol(page)).toHaveValue('keep_draft');
  expect(h.previews.at(-1).inventoryRevision).toBe(2);
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test("iBGP 真实预检允许空域，只使用两个端点明确填写的 IGP 地址", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#authTitle")).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.locator("#authPassword").fill("playwright-admin-password");
  if (await page.locator("#authTitle").textContent() === "设置管理密码") {
    await page.locator("#authConfirmation").fill("playwright-admin-password");
  }
  await page.locator("#authSubmitButton").click();
  await page.locator("#ibgpWorkspaceTab").click();
  await page.getByRole("button", { name: "新建域", exact: true }).click();
  await expect(page.locator(".ibgp-node")).toHaveCount(2);
  async function preflight() {
    const result = page.waitForResponse(r => r.url().endsWith("/api/ibgp-domains/preview"));
    await page.getByRole("button", { name: /^保存域/ }).last().click();
    const response = await result;
    const data = await response.json();
    expect(response.status(), data.error).toBe(200);
    expect(data.valid).toBe(true);
    await expect(page.getByRole("button", { name: data.affectedNodeIds.length ? /^确认应用/ : /^仅保存域信息/ })).toBeEnabled();
    await page.getByRole("dialog", { name: "保存前预检" }).getByRole("button", { name: "取消", exact: true }).click();
    return data;
  }
  await expect(page.locator(".ibgp-workspace .protocol-context-strip")).toContainText("0 个域成员");
  const empty = await preflight();
  expect(empty.domain.members).toEqual([]);
  expect(empty.affectedNodeIds).toEqual([]);
  await page.getByRole("button", { name: "添加连接", exact: true }).click();
  await page.locator(".ibgp-node").filter({ hasText: "E2E Router" }).click();
  await page.locator(".ibgp-node").filter({ hasText: "E2E Edge" }).click();
  await page.getByRole("button", { name: "同时查看双端", exact: true }).click();
  const addresses = page.locator(".ibgp-side-editor .ibgp-transport-field input");
  await expect(addresses).toHaveCount(2);
  await addresses.nth(0).fill("10.10.0.1");
  await addresses.nth(1).fill("10.10.0.2");
  await expect(page.locator(".ibgp-workspace .protocol-context-strip")).toContainText("2 个域成员");
  const pair = await preflight();
  expect(pair.domain.members).toEqual([{ nodeId: "local", address: "10.10.0.1" }, { nodeId: "edge", address: "10.10.0.2" }]);
  expect(pair.sides.find((item: { nodeId: string }) => item.nodeId === "local").config).toContain("10.10.0.2");
  expect(pair.sides.find((item: { nodeId: string }) => item.nodeId === "edge").config).toContain("10.10.0.1");
});

test('iBGP 双端状态独立呈现，重试和停用草稿不会掩盖另一端结果', async ({ page }) => {
  let fail = true;
  await page.route('**/api/nodes/*/runtime', async route => {
    const nodeId = new URL(route.request().url()).pathname.split('/').at(-2);
    if (nodeId === 'edge' && fail) return route.fulfill({ status: 503, json: { error: '邻端巡检超时' } });
    return route.fulfill({ json: { nodeId, runtime: {
      nodeId, reachable: true, error: null, bird2: true,
      protocols: [{ name: nodeId === 'edge' ? 'core_1' : 'core_0', configured: true, established: true, disabled: false }],
    } } });
  });
  const h = await fixture(page);
  const states = page.locator('.ibgp-pair-status .ibgp-status');
  await expect(states.nth(0)).toContainText('已建立');
  await expect(states.nth(1)).toContainText('读取失败');
  await expect(page.locator('.ibgp-runtime-errors')).toContainText('邻端巡检超时');
  fail = false;
  await page.getByRole('button', { name: '刷新双端状态' }).click();
  await expect(states.nth(1)).toContainText('已建立');
  await expect(page.locator('.ibgp-runtime-errors')).toHaveCount(0);
  await page.locator('.pair-title label').filter({ hasText: '启用当前连接' }).click();
  await protocol(page).fill('pending_name');
  const note = page.locator('.ibgp-runtime-draft');
  await expect(note).toContainText('将停用连接');
  await expect(note).toContainText('pending_name');
  await page.getByRole('button', { name: '刷新双端状态' }).click();
  for (const [i, name] of ['core_0', 'core_1'].entries()) {
    await expect(states.nth(i)).toContainText('已建立');
    await expect(states.nth(i)).toContainText(name);
  }
  expect(h.writes).toHaveLength(0);
  await review(page);
  await apply(page);
  await expect(states.nth(0)).toContainText('已停用');
  await expect(states.nth(1)).toContainText('已停用');
  await expect(note).toHaveCount(0);
  expect(h.writes).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test('iBGP 画布键盘操作与取消拖动不会修改布局或产生部署请求', async ({ page }) => {
  const h = await fixture(page);
  let patches = 0;
  page.on('request', request => {
    if (request.method() === 'PATCH' && request.url().endsWith('/layout')) patches++;
  });
  const canvas = page.getByRole('group', { name: 'iBGP 拓扑画布' });
  await canvas.focus();
  const world = canvas.locator('.topology-world');
  const transform = await world.evaluate(el => el.style.transform);
  await canvas.press('ArrowDown');
  await expect.poll(() => world.evaluate(el => el.style.transform)).not.toEqual(transform);
  await canvas.press('=');
  await canvas.press('Home');
  await expect.poll(() => world.evaluate(el => el.style.transform)).toBe(transform);
  const card = canvas.locator('.ibgp-node').first();
  await card.scrollIntoViewIfNeeded();
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + 50);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect.poll(async () => (await card.boundingBox())?.x).toBeCloseTo(box.x, 0);
  expect(patches).toBe(0);
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test('iBGP 控制台在侧栏临界宽度和较窄的窗口保留双端编辑入口', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  const h = await fixture(page);
  const canvas = page.locator('.ibgp-canvas');
  const panel = page.locator('.ibgp-pair-workspace');
  const widths = testInfo.project.name === 'mobile' ? [320, 480, 700] : [1024, 1199, 1200, 1366, 1536];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 800 });
    await expect(canvas).toBeVisible();
    await expect(panel.getByRole('button', { name: '同时查看双端' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const overflow = await panel.evaluate(element => {
      const control = element.querySelector<HTMLElement>('.ibgp-pair-jump')!;
      return Math.max(control.scrollWidth - control.clientWidth, element.scrollWidth - element.clientWidth);
    });
    expect.soft(overflow, width + 'px endpoint panel').toBeLessThanOrEqual(1);
    if (width === 1200 || width === 320) await page.screenshot({ path: testInfo.outputPath('ibgp-' + width + '-dark.png') });
  }
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toHaveLength(0);
});

test('iBGP 预检会恢复另一端的无效地址族并定位到具体输入框', async ({ page }) => {
  const h = await fixture(page);
  await page.getByRole('button', { name: '编辑 E2E Edge', exact: true }).click();
  const right = page.locator('.ibgp-side-editor[data-node-id="edge"]');
  await right.locator('.afi-tab').filter({ hasText: 'IPv6' }).click();
  const policy = right.locator('[data-family=ipv6] .channel-policy-disclosure').first();
  await policy.locator('summary').click();
  await policy.locator('label').filter({ hasText: '自定义' }).click();
  await policy.locator('label').filter({ hasText: '当前项编写' }).click();
  const editor = policy.locator('.policy-source-editor');
  await editor.fill('');
  await policy.locator('summary').click();
  await right.locator('.afi-tab').filter({ hasText: 'IPv4' }).click();
  await page.getByRole('button', { name: '编辑 E2E Router', exact: true }).click();
  await expect(right).toBeHidden();
  await page.getByRole('button', { name: /^保存域/ }).last().click();
  await expect(right).toBeVisible();
  await expect(editor).toBeFocused();
  await expect(page.getByRole('dialog', { name: '保存前预检' })).toBeHidden();
  expect(h.previews).toHaveLength(0);
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toHaveLength(0);
});

test('iBGP 同名同连接数的冲突对照显示 ASN、两端协议和端口，隐藏凭据与手写源', async ({ page }) => {
  const h = await fixture(page);
  await protocol(page).fill('pending_left');
  h.changeBothEnds();
  await page.getByRole('button', { name: /^保存域/ }).last().click();
  await page.getByRole('button', { name: '加载最新版本并对比', exact: true }).click();
  const comparison = page.getByRole('region', { name: 'iBGP 草稿与最新配置对比' });
  await expect(comparison).toBeVisible();
  const asn = comparison.locator('dl > div').filter({ hasText: '内部 ASN' });
  await expect(asn).toContainText('64512');
  await expect(asn).toContainText('64515');
  const edge = comparison.locator('details').filter({ hasText: '邻接 pair' });
  for (const text of ['已启用', '已停用', 'pending_left', 'remote_left', 'core_1', '5179']) {
    await expect(edge).toContainText(text);
  }
  await expect(comparison).not.toContainText('PRIVATE_');
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test('iBGP 删除核对已保存名称、会话范围和未保存草稿，取消后保留编辑', async ({ page }) => {
  const h = await fixture(page);
  await page.locator('#ibgpName').fill('Pending name');
  let message = '';
  page.once('dialog', async dialog => { message = dialog.message(); await dialog.dismiss(); });
  await page.locator('.ibgp-toolbar').getByRole('button', { name: '删除', exact: true }).click();
  expect(message).toContain('“Core”');
  expect(message).toContain('2 个会话配置');
  expect(message).toContain('未保存的本地修改');
  expect(message).not.toContain('Pending name');
  await expect(page.locator('#ibgpName')).toHaveValue('Pending name');
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test('iBGP 断开后只移除指定孤立成员，支持取消、恢复与重新连接，保留其他孤立成员', async ({ page }) => {
  const h = await fixture(page, true, true);
  const isolated = page.getByRole('region', { name: '无连接的域成员' });
  const removeA = isolated.getByRole('button', { name: '从域移除 E2E Router' });
  const restoreA = isolated.getByRole('button', { name: '恢复成员 E2E Router' });
  const removePair = page.getByRole('button', { name: '移除连接', exact: true });
  const members = page.locator('.ibgp-workspace .protocol-context-strip');
  await expect(removeA).toHaveCount(0);
  await expect(isolated.getByRole('button', { name: '从域移除 Spare Router' })).toBeVisible();
  await protocol(page).fill('keep_a_draft');
  await removePair.click();
  await expect(members).toContainText('4 个域成员');
  const prompt = page.waitForEvent('dialog');
  page.once('dialog', dialog => dialog.dismiss());
  await removeA.click();
  expect((await prompt).message()).toContain('Core');
  await expect(removeA).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await removeA.click();
  await expect(members).toContainText('3 个域成员');
  await expect(page.locator('.ibgp-node[data-topology-node="local"]')).toContainText('待移除');
  await restoreA.click();
  await expect(members).toContainText('4 个域成员');
  page.once('dialog', dialog => dialog.accept());
  await removeA.click();
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await page.locator('.ibgp-node[data-topology-node="edge"]').click();
  await page.locator('.ibgp-node[data-topology-node="local"]').click();
  await expect(members).toContainText('4 个域成员');
  await expect(restoreA).toHaveCount(0);
  await review(page);
  expect(h.previews.at(-1).sessionUpdates).toContainEqual(expect.objectContaining({ id: 'left', protocolName: 'keep_a_draft' }));
  await page.getByRole('dialog', { name: '保存前预检' }).getByRole('button', { name: '取消', exact: true }).click();
  await removePair.click();
  await expect(removeA).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await removeA.click();
  await review(page);
  const pending = h.previews.at(-1);
  expect(pending.members.map((item: IbgpMember) => item.nodeId)).toEqual(['edge', 'spare', 'third']);
  expect(pending.sessionUpdates.map((item: BgpSession) => item.id)).toEqual(['edge_bc', 'third_bc']);
  await expect(page.locator('.ibgp-review-affected')).toContainText('配置无变化 1');
  await expect(page.locator('.ibgp-review-affected')).toContainText('将从域中移除 1 个成员');
  await expect(page.locator('.ibgp-review-affected')).toContainText('E2E Router (local)');
  await apply(page);
  expect(h.writes).toHaveLength(1);
  expect(h.writes[0].members).toEqual(pending.members);
  await expect(page.locator('.ibgp-node[data-topology-node="local"]')).toContainText('未加入');
  await expect(isolated.getByRole('button', { name: '从域移除 Spare Router' })).toBeVisible();
  expect(h.errors).toEqual([]);
});

test('iBGP 同版本同目标的旧预检内容不允许提交', async ({ page }) => {
  const h = await fixture(page);
  await review(page);
  await page.getByRole('dialog', { name: '保存前预检' }).getByRole('button', { name: '取消', exact: true }).click();
  h.replay();
  await protocol(page).fill('newer_draft');
  await page.getByRole('button', { name: /^保存域/ }).last().click();
  await expect(page.getByRole('dialog', { name: '保存前预检' })).toContainText('预检凭据');
  await expect(page.getByRole('button', { name: /^确认应用/ })).toBeDisabled();
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test('iBGP 应用与读回都缺少一端时保留原草稿并进入核对', async ({ page }) => {
  const h = await fixture(page);
  await protocol(page).fill('verify_both_sides');
  await review(page);
  h.truncateReceipt();
  await apply(page);
  await expect(page.getByRole('button', { name: '加载最新版本并对比' })).toBeVisible();
  await expect(protocol(page)).toHaveValue('verify_both_sides');
  expect(h.writes).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test('iBGP 冲突按已保存成员核对，忽略新增候选节点', async ({ page }) => {
  const h = await fixture(page);
  await protocol(page).fill('local_change');
  h.onboardNode();
  await page.getByRole('button', { name: /^保存域/ }).last().click();
  await page.getByRole('button', { name: '加载最新版本并对比' }).click();
  const comparison = page.locator('.ibgp-comparison');
  const count = comparison.locator('dl > div').filter({ hasText: '成员数' });
  await expect(count.locator('dd')).toHaveText(['本地草稿2', '服务端最新2']);
  await expect(comparison).not.toContainText('成员 spare');
  await page.getByRole('button', { name: '保留本地草稿并重新预检' }).click();
  await expect(page.getByRole('button', { name: /^确认应用/ })).toBeEnabled();
  expect(h.previews.at(-1).members).toHaveLength(2);
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test("iBGP 同屏对照端口与导出策略，定位两端、返回和还原原值均不误报", async ({ page }, info) => {
  const h = await fixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const summary = page.locator(".ibgp-pair-workspace .pair-compare");
  const controls = page.getByRole("button", { name: /^保存域/ }).last();
  await protocol(page).fill("draft_then_restore");
  await expect(controls).toHaveAccessibleName(/有未保存修改/);
  await protocol(page).fill("core_0");
  await expect(controls).toHaveAccessibleName("保存域");
  const ports = summary.getByRole("button", { name: /本地端口/ });
  await ports.nth(1).click();
  const bPort = page.locator(".ibgp-side-editor").nth(1).locator('input[id$="-port"]').first();
  await expect(bPort).toBeFocused();
  await bPort.fill("2179");
  await page.setViewportSize({ width: 390, height: 376 });
  await expect(bPort).toBeFocused();
  await expect(bPort).toBeInViewport({ ratio: 1 });
  await expect.poll(() => bPort.evaluate(field => {
    const box = field.getBoundingClientRect();
    const heading = document.querySelector(".pair-return")!.getBoundingClientRect();
    return box.top > heading.bottom && box.bottom < innerHeight - 40;
  })).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "返回双端摘要" }).click();
  await expect(ports.nth(1)).toBeFocused();
  const exports = summary.getByRole("button", { name: /IPv4 导出/ });
  await exports.nth(0).click();
  const aExport = page.locator('.ibgp-side-editor').first().locator('[data-family=ipv4] [data-direction=export] select[id$="-formAction"]');
  await expect(aExport).toBeFocused();
  await aExport.selectOption("all");
  await page.getByRole("button", { name: "返回双端摘要" }).click();
  await summary.getByRole("button", { name: "仅看不同" }).click();
  await expect(summary).toContainText("2179");
  await expect(summary).toContainText("发布全部");
  await expect(summary).toContainText("禁止发布");
  await expect(summary).not.toContainText("RR Client");
  await expect(ports.first()).toBeInViewport({ ratio: 1 });
  await expect(exports.nth(1)).toBeInViewport({ ratio: 1 });
  await summary.screenshot({ path: info.outputPath("pair-compare.png"), animations: "disabled" });
  await review(page);
  const reviewed = page.locator(".ibgp-review-dialog .pair-compare");
  await expect(reviewed).toContainText("2179");
  await expect(reviewed).toContainText("RR Client");
  await expect(reviewed).toContainText("发布全部");
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test("iBGP 未修改表单与零节点范围时不重复保存，改名后仅保存域信息", async ({ page }) => {
  const h = await fixture(page);
  h.sameConfig();
  const modal = page.getByRole("dialog", { name: "保存前预检" });
  await page.getByRole("button", { name: /^保存域/ }).last().click();
  await expect(modal.getByRole("button", { name: "无变更" })).toBeDisabled();
  await modal.getByRole("button", { name: "取消", exact: true }).click();
  expect(h.writes).toHaveLength(0);
  await page.locator("#ibgpName").fill("Updated Core");
  await review(page);
  await expect(modal.getByRole("button", { name: "仅保存域信息" })).toBeEnabled();
  await expect(modal).toContainText("不会向节点下发");
  expect(h.writes).toHaveLength(0);
});
