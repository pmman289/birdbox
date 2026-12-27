import { reviewHeaders, deploymentReport } from "./review-fixtures";
import { expect, test, type Page } from '@playwright/test';
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });

async function expandFilters(page: Page) {
  const toggle = page.locator(".resource-filter-toggle");
  await toggle.waitFor({ state: "attached" });
  if (await toggle.isVisible() && await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
}

async function fixture(page: Page, staticCount = 47, withReferences = false, agentCount = 25) {
 const statics = Array.from({ length: staticCount }, (_, offset) => {
  const i = offset + 1, family = i % 2 ? 'ipv4' : 'ipv6';
  return { id: `list_static_${i}`, nodeId: i <= 30 ? 'local' : 'edge', name: `list_static_${i}`, label: `业务路由 ${String(i).padStart(2, '0')}`, family, defineId: null, action: null, routeActions: {}, routeFilters: {}, import: 'all', export: 'none', raw: '', enabled: i % 3 !== 0, importPolicy: { mode: 'form', formAction: 'all', steps: [], filterId: null }, table: { name: family === 'ipv4' ? 'master4' : 'master6', source: 'existing' }, routes: [{ id: `r${i}`, prefix: family === 'ipv4' ? `198.18.${i}.0/24` : `2001:db8:${i}::/48`, type: 'blackhole', nextHops: [], recursiveVia: null, enabled: true, filter: { operations: [], custom: '' } }] };
 });
 const defines = Array.from({ length: 25 }, (_, offset) => {
  const i = offset + 1; return { id: `list_define_${i}`, name: `LIST_PREFIX_${i}`, label: `前缀 ${String(i).padStart(2, '0')}`, nodeIds: i % 3 === 0 ? null : ['local'], type: 'cidr4', enabled: true, entries: [`203.0.${i}.0/24`], entrySource: { kind: 'manual' }, sync: { status: 'never' } };
 });
 const moves: { id: string; direction: 'up' | 'down'; inventoryRevision: number }[] = [];
 const writes: unknown[] = [], errors: string[] = [];
 let revision = 17;
 let snapshot: Promise<any> | null = null;
 page.on('pageerror', e => errors.push(e.message));
 await page.route('**/api/nodes/*/interfaces', route => route.fulfill({ json: { interfaces: [] } }));
 await page.route('**/api/dashboard**', async route => {
  snapshot ??= route.fetch().then(response => response.json());
  const data = structuredClone(await snapshot);
  data.inventoryRevision = revision;
  const agents = Array.from({ length: agentCount }, (_, i) => ({ ...data.inventory.nodes[0], id: `list_agent_${i + 1}`, name: `Agent ${String(i + 1).padStart(2, '0')}`, transport: 'agent', routerId: `192.0.2.${i + 40}` }));
  data.inventory.nodes.push(...agents); data.inventory.staticProtocols = statics; data.staticProtocols = statics; data.inventory.defines = defines;
  if (withReferences) {
    data.inventory.functions.push({ id: 'fn_ref', name: 'fn_ref', label: '引用测试', source: 'function fn_ref() { return true; }', enabled: true, nodeIds: null });
    data.inventory.filters.push({ id: 'filter_ref', name: 'filter_ref', label: '过滤测试', source: 'filter filter_ref { if fn_ref() then accept; }', enabled: true, nodeIds: null });
    data.inventory.staticProtocols[0] = { ...statics[0], importPolicy: { mode: 'custom', filterId: 'filter_ref' } };
    data.inventory.staticProtocols[1] = { ...statics[1], importPolicy: { mode: 'custom', inlineFilterSource: 'if fn_ref() then accept;' } };
    data.inventory.staticProtocols[2] = { ...statics[2], importPolicy: { mode: 'custom', inlineFilterSource: 'print "fn_ref"; # fn_ref()' } };
  }
  data.health.nodeStatuses = [...(data.health.nodeStatuses ?? []), ...agents.filter((_, i) => i % 3 !== 0).map((node, i) => ({ nodeId: node.id, reachable: i % 2 === 0, bird2: true, status: 'ready' }))];
  await route.fulfill({ json: data });
 });
 await page.route(/\/api\/defines\/[^/]+\/move$/, async route => {
  const id = new URL(route.request().url()).pathname.split('/').at(-2), body = route.request().postDataJSON(); moves.push({ id, ...body });
  if (body.inventoryRevision !== revision) return route.fulfill({ status: 409, json: { code: 'STATE_CONFLICT', error: '库存已变化' } });
  revision++;
  const index = defines.findIndex(d => d.id === id), target = index + (body.direction === 'down' ? 1 : -1); [defines[index], defines[target]] = [defines[target]!, defines[index]!];
  await route.fulfill({ json: { resource: defines[target], inventoryRevision: revision, inventory: { defines }, deployment: deploymentReport() } });
 });
 await page.route(/\/api\/statics(?:[/?].*)?$/, async route => {
  const url = new URL(route.request().url()), method = route.request().method();
  if (url.pathname.endsWith('/preview')) { const body = route.request().postDataJSON(); return route.fulfill({ headers: reviewHeaders(route), json: { valid: true, previewId: 'list-preview', candidateHash: 'reviewed-static', inventoryRevision: revision, resource: { ...body, id: body.id ?? 'new_static' }, configs: [{ nodeId: body.nodeId, config: `protocol static ${body.name} { ipv4; }`, diff: '+ route', validation: { ok: true, stdout: 'Syntax OK', stderr: '' } }] } }); }
  const id = url.pathname.split('/').at(-1);
  if (method === 'DELETE') { statics.splice(statics.findIndex(s => s.id === id), 1); return route.fulfill({ json: { inventoryRevision: ++revision, inventory: { staticProtocols: statics }, deployment: deploymentReport() } }); }
  const body = route.request().postDataJSON(); writes.push(body);
  if (method === 'PUT') { const index = statics.findIndex(s => s.id === id); statics[index] = { ...statics[index], ...body }; }
  else statics.push({ ...body, id: 'new_static' });
  await route.fulfill({ json: { inventoryRevision: ++revision, inventory: { staticProtocols: statics }, resource: method === 'PUT' ? statics.find(s => s.id === id) : statics.at(-1), deployment: deploymentReport() } });
 });
 await page.goto('/'); const title = page.locator('#authTitle'); await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
 await page.locator('#authPassword').fill('playwright-admin-password'); if (await title.textContent() === '设置管理密码') await page.locator('#authConfirmation').fill('playwright-admin-password'); await page.locator('#authSubmitButton').click(); await expect(page.locator('#appMain')).toBeVisible(); await page.locator('#resourceWorkspaceTab').click();
 return { statics, defines, moves, writes, errors, moveElsewhere() {
   const adjacent = defines.slice(10, 12);
   expect(adjacent).toHaveLength(2);
   defines.splice(10, 2, ...adjacent.reverse());
   revision++;
 } };
}

test('resource list combines filters, pages, sort, reset, refresh and independent tab queries', async ({ page }) => {
 const h = await fixture(page); await page.locator('#resourceStaticsTab').click(); const rows = page.locator('#managementStaticRows > tr');
 await expect(rows).toHaveCount(20); await expect(page.locator('.resource-page-summary')).toContainText('共 47 项');
 await page.locator('#resourcePageSize').selectOption('10'); await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(rows.first()).toHaveAttribute('data-resource-id', 'list_static_11');
 await page.locator('#resourceDefinesTab').click(); await page.locator('#resourcePageSize').selectOption('10'); await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page.locator('#managementDefineRows > tr').first().locator('td').nth(3)).toHaveText('11');
 await page.locator('#resourceStaticsTab').click(); await expect(page.locator('#resourcePageSize')).toHaveValue('10'); await expect(rows.first()).toHaveAttribute('data-resource-id', 'list_static_11');
 await expandFilters(page);
 await page.locator('#resourceStatusFilter').selectOption('disabled'); await page.locator('#resourceFamilyFilter').selectOption('ipv6'); await page.locator('#resourceNodeFilter').selectOption('edge');
 await expect(rows).toHaveCount(2); await expect(page.getByRole('button', { name: '第 1 页', exact: true })).toHaveAttribute('aria-current', 'page');
 await page.locator('#resourceKeyword').fill('198.18.42'); await expect(page.getByTestId('resource-list-empty')).toContainText('未找到匹配'); // IPv6 row cannot match an IPv4 prefix.
 await page.locator('#resourceKeyword').fill('LIST_STATIC_42'); await expect(rows).toHaveCount(1); await expect(rows).toContainText('业务路由 42');
 await page.getByRole('button', { name: '刷新列表', exact: true }).click(); await expect(page.locator('#resourceStatusFilter')).toHaveValue('disabled'); await expect(rows).toContainText('业务路由 42');
 await page.locator('#resourceKeyword').fill('不存在'); await page.getByRole('button', { name: '清除全部筛选', exact: true }).click(); await expect(rows).toHaveCount(10);
 await page.locator('#resourceSort').selectOption('name-desc'); await expect(rows.first()).toHaveAttribute('data-resource-id', 'list_static_47');
 await page.locator('#resourceDefinesTab').click(); await expect(page.locator('#resourcePageSize')).toHaveValue('10'); await expect(page.getByRole('button', { name: '第 2 页', exact: true })).toHaveAttribute('aria-current', 'page');
 expect(h.errors).toEqual([]); expect(h.writes).toHaveLength(0);
});

test('last-page edit/delete clamps pagination and a newly created resource is revealed on its page', async ({ page }) => {
 const h = await fixture(page, 21); await page.locator('#resourceStaticsTab').click(); await page.getByRole('button', { name: '下一页', exact: true }).click();
 await page.getByRole('button', { name: '编辑 Static list_static_21', exact: true }).click(); await page.locator('#staticLabel').fill('已编辑的最后一项'); await page.locator('#saveStaticButton').click(); await expect(page.locator('#staticServerPreview')).toContainText('预检通过'); await page.locator('#saveStaticButton').click(); await expect(page.locator('#staticDialog')).not.toBeVisible();
 await expect(page.locator('#managementStaticRows > tr')).toHaveCount(1); await expect(page.locator('#managementStaticRows')).toContainText('已编辑的最后一项');
 await page.getByRole('button', { name: '编辑 Static list_static_21', exact: true }).click(); page.once('dialog', d => d.accept()); await page.locator('#deleteStaticButton').click(); await expect(page.locator('#staticDialog')).not.toBeVisible();
 await expect(page.locator('#managementStaticRows > tr')).toHaveCount(20); await expect(page.getByRole('button', { name: '第 1 页', exact: true })).toHaveAttribute('aria-current', 'page');
 await page.getByRole('button', { name: '+ 添加 Static', exact: true }).click(); await page.locator('#staticLabel').fill('新增分页资源'); await page.locator('#staticName').fill('new_list_static'); await page.locator('#addStaticRouteButton').click(); const card = page.getByTestId('static-direct-route'); await card.getByLabel('目标网段', { exact: true }).fill('203.0.113.0/24'); await card.getByLabel('转发方式', { exact: true }).selectOption('blackhole');
 await page.locator('#saveStaticButton').click(); await expect(page.locator('#staticServerPreview')).toContainText('预检通过'); await page.locator('#saveStaticButton').click(); await expect(page.locator('#staticDialog')).not.toBeVisible();
 await expect(page.locator('#managementStaticRows')).toContainText('新增分页资源'); await expect(page.getByRole('button', { name: '第 2 页', exact: true })).toHaveAttribute('aria-current', 'page'); expect(h.errors).toEqual([]);
});

test('declaration positions and moves stay global across pages and are protected in filtered views', async ({ page }) => {
 const h = await fixture(page); await page.locator('#resourceDefinesTab').click(); await page.locator('#resourcePageSize').selectOption('10'); await page.getByRole('button', { name: '下一页', exact: true }).click();
 const first = page.locator('#managementDefineRows > tr').first(); await expect(first.locator('td').nth(3)).toHaveText('11'); await expect(first.getByRole('button', { name: '上移 Define LIST_PREFIX_11', exact: true })).toBeEnabled();
 await first.getByRole('button', { name: '上移 Define LIST_PREFIX_11', exact: true }).click(); await expect(page.locator('#managementDefineRows > tr').first()).toHaveAttribute('data-resource-id', 'list_define_10'); expect(h.moves).toEqual([{ id: 'list_define_11', direction: 'up', inventoryRevision: 17 }]);
 await page.locator('#resourceKeyword').fill('LIST_PREFIX_11'); await expect(page.locator('#managementDefineRows > tr')).toHaveCount(1); await expect(page.locator('#managementDefineRows td').nth(3)).toHaveText('10'); await expect(page.getByRole('button', { name: '上移 Define LIST_PREFIX_11', exact: true })).toBeDisabled();
 await expandFilters(page);
 await page.getByRole('button', { name: '重置筛选', exact: true }).click(); await page.locator('#resourceSort').selectOption('name-desc'); await expect(page.locator('#managementDefineRows [data-move-resource]:enabled')).toHaveCount(0); expect(h.errors).toEqual([]);
});

test('conflicting declaration move refreshes the same page and never replays the stale action', async ({ page }) => {
  const h = await fixture(page);
  await page.locator('#resourceDefinesTab').click();
  await page.locator('#resourcePageSize').selectOption('10');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  h.moveElsewhere();
  await page.getByRole('button', { name: '上移 Define LIST_PREFIX_11', exact: true }).click();
  await expect(page.locator('#toastRegion')).toContainText('库存已变化，未移动资源');
  await expect(page.locator('#managementDefineRows > tr').first()).toHaveAttribute('data-resource-id', 'list_define_12');
  expect(h.moves).toEqual([{ id: 'list_define_11', direction: 'up', inventoryRevision: 17 }]);
  await page.getByRole('button', { name: '上移 Define LIST_PREFIX_11', exact: true }).click();
  await expect(page.locator('#managementDefineRows > tr').first()).toHaveAttribute('data-resource-id', 'list_define_11');
  expect(h.moves.at(-1)?.inventoryRevision).toBe(18);
});

test('policy counts include indirect and inline Static references but ignore comments and strings', async ({ page }) => {
  const h = await fixture(page, 3, true);
  await page.locator('#resourceFunctionsTab').click();
  await expect(page.locator('#managementFunctionRows [data-resource-id="fn_ref"] td').nth(4)).toHaveText('3');
  await page.locator('#resourceFiltersTab').click();
  await expect(page.locator('#managementFilterRows [data-resource-id="filter_ref"] td').nth(3)).toHaveText('1');
  expect(h.errors).toEqual([]);
});

test('node selections distinguish this page and all filtered Agents, retain hidden selections and can be cleared', async ({ page }) => {
 const h = await fixture(page); await page.getByRole('checkbox', { name: '选择本页 Agent', exact: true }).check(); await expect(page.locator('.selection-count')).toContainText('已选 18 个');
 await page.getByRole('button', { name: '下一页', exact: true }).click(); await page.locator('#managementNodeRows input[type=checkbox]').first().check(); await expect(page.locator('.selection-count')).toContainText('已选 19 个'); await expect(page.locator('.selection-count')).toContainText('18 个不在本页');
 await expandFilters(page);
 await page.locator('#resourceTypeFilter').selectOption('agent'); await page.getByRole('button', { name: '选择全部筛选结果（25 个 Agent）', exact: true }).click(); await expect(page.locator('.selection-count')).toContainText('已选 25 个');
 await page.locator('#resourceTypeFilter').selectOption('ssh'); await expect(page.locator('#managementNodeRows > tr')).toHaveCount(1); await expect(page.getByRole('checkbox', { name: '选择本页 Agent', exact: true })).toBeDisabled(); await expect(page.locator('.selection-count')).toContainText('25 个不在本页');
 await page.getByRole('button', { name: '清除选择', exact: true }).click(); await expect(page.getByRole('button', { name: '批量升级 Agent', exact: true })).toHaveCount(0); expect(h.errors).toEqual([]);
});

for (const width of [375, 390, 430]) test(`resource filters, long tables and pagination fit ${width}px`, async ({ page }) => {
 await page.setViewportSize({ width, height: 844 }); const h = await fixture(page); await page.locator('#resourceStaticsTab').click(); await expect(page.locator('#managementStaticRows > tr')).toHaveCount(20); await page.locator('#resourcePageSize').selectOption('10'); await page.locator('#resourcePageJump').fill('5'); await page.getByRole('button', { name: '前往', exact: true }).click(); await expect(page.locator('#managementStaticRows > tr')).toHaveCount(7);
 await expandFilters(page);
 const overflow = await page.locator('#resourceWorkspaceApp').evaluate(el => ({ page: document.documentElement.scrollWidth, viewport: innerWidth, controls: [...el.querySelectorAll<HTMLElement>('.resource-list-filters, .resource-pagination, .resource-results-toolbar')].map(e => ({ width: e.clientWidth, scroll: e.scrollWidth })) })); expect(overflow.page).toBeLessThanOrEqual(overflow.viewport + 1); expect(overflow.controls.every(e => e.scroll <= e.width + 1)).toBe(true);
 await page.locator('#resourceFamilyFilter').selectOption('ipv6'); await expect(page.getByRole('button', { name: '第 1 页', exact: true })).toHaveAttribute('aria-current', 'page'); await page.locator('#resourceKeyword').fill('不匹配'); await expect(page.getByTestId('resource-list-empty')).toBeVisible(); await page.getByRole('button', { name: '清除全部筛选', exact: true }).click(); await expect(page.locator('#managementStaticRows > tr')).toHaveCount(10);
 expect(h.errors).toEqual([]);
});

const upgradeTime = "2026-12-26T11:00:00Z";
function runningUpgrade(id: string, ids: string[]) {
  return {
    id, status: "running", targetVersion: "new", createdAt: upgradeTime, startedAt: upgradeTime,
    currentNodeId: ids[0], finishedAt: null, items: ids.map((nodeId, index) => ({
      nodeId, targetVersion: "new", runningVersion: null, verifyUntil: null, error: null,
      startedAt: index === 0 ? upgradeTime : null, finishedAt: null, status: index === 0 ? "running" : "pending",
    })),
  };
}
function upgradeReceipt(nodeId: string) {
  return { nodeId, taskId: "upgrade_" + nodeId, ok: true, stdout: "", stderr: "", targetVersion: "new", stage: "replaced" };
}

test('batch Agent upgrade survives dialog close, restores completed status and fits mobile width', async ({ page }) => {
 const h = await fixture(page);
 const agentIds = Array.from({ length: 25 }, (_, i) => `list_agent_${i + 1}`);
 await page.route('**/api/agent/status', route => route.fulfill({ json: { agents: agentIds.map((nodeId) => ({ nodeId, connected: true, agentVersion: 'old', architecture: 'amd64', platform: 'linux', hostname: nodeId })) } }));
 let currentJob: any = null;
 let completeJob = false;
 await page.route('**/api/agent/upgrades/batch', async route => {
  if (route.request().method() === 'POST') {
   const body = route.request().postDataJSON();
   const ids = body.nodes.map((item: any) => item.nodeId);
   currentJob = runningUpgrade('batch-test', ids);
   return route.fulfill({ status: 202, json: { job: currentJob } });
  }
  if (completeJob && currentJob) {
   currentJob = { ...currentJob, status: 'completed', currentNodeId: null, finishedAt: upgradeTime,
     items: currentJob.items.map((item: any, index: number) => index === 0
       ? { ...item, status: 'success', runningVersion: 'new', result: upgradeReceipt(item.nodeId), finishedAt: upgradeTime }
       : { ...item, status: 'skipped', error: index === 1 ? '已是最新版本 new' : 'Agent 当前未连接', finishedAt: upgradeTime }) };
  }
  return route.fulfill({ json: { job: currentJob } });
 });
 await page.getByRole('button', { name: '选择全部筛选结果（25 个 Agent）', exact: true }).click();
 await page.getByRole('button', { name: '批量升级 Agent', exact: true }).click();
 await expect(page.getByRole('dialog', { name: '批量升级 Agent' })).toBeVisible();
 await page.getByRole('button', { name: '开始批量升级', exact: true }).click();
 await expect(page.getByRole('dialog', { name: '批量升级 Agent' })).toContainText('升级中');
 await page.getByRole('button', { name: '关闭，后台继续', exact: true }).click();
 await expect(page.getByRole('dialog', { name: '批量升级 Agent' })).not.toBeVisible();
 completeJob = true;
 await page.setViewportSize({ width: 390, height: 844 });
 await page.getByRole('button', { name: '批量升级 Agent', exact: true }).click();
 await expect(page.getByRole('dialog', { name: '批量升级 Agent' })).toContainText('成功 1');
 await expect(page.getByRole('dialog', { name: '批量升级 Agent' })).toContainText('已是最新版本');
 expect(await page.getByRole('dialog', { name: '批量升级 Agent' }).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
 expect(h.errors).toEqual([]);
});

test("batch Agent dialog separates overlapping selections and stops following a replaced job", async ({ page }) => {
  const h = await fixture(page);
  const nodeId = "list_agent_1";
  const starts: string[][] = [];
  let reads = 0;
  const old = runningUpgrade("previous", [nodeId, "list_agent_2"]);
  const completed = { ...old, status: "completed", currentNodeId: null, finishedAt: upgradeTime,
    items: old.items.map(item => ({ ...item, startedAt: upgradeTime, finishedAt: upgradeTime, status: "failed", error: "unrelated job" })) };
  await page.route("**/api/agent/status", route => route.fulfill({
    json: { agents: [{ nodeId, connected: true, architecture: "mips64el", agentVersion: "old" }] },
  }));
  await page.route("**/api/agent/upgrades/batch", route => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { nodes: { nodeId: string }[] };
      starts.push(body.nodes.map(node => node.nodeId));
      return route.fulfill({ status: 202, json: { job: runningUpgrade("mine", [nodeId]) } });
    }
    reads++;
    return route.fulfill({ json: { job: completed } });
  });
  await page.locator("#managementNodeRows tr").filter({ hasText: "Agent 01" }).getByRole("checkbox").check();
  await page.getByRole("button", { name: "批量升级 Agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  await expect(dialog).toContainText("Agent 在线");
  await expect(dialog).not.toContainText("unrelated job");
  await dialog.getByRole("button", { name: "开始批量升级" }).click();
  await expect(dialog).toContainText("升级中");
  await expect(dialog.getByRole("alert")).toContainText("无法返回原任务");
  await expect(dialog).not.toContainText("unrelated job");
  expect(starts).toEqual([[nodeId]]);
  expect(reads).toBe(2);
  await dialog.getByRole("button", { name: "刷新状态" }).click();
  await expect(dialog).toContainText("Agent 在线");
  await dialog.getByRole("button", { name: "取消" }).click();
  expect(starts).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test("cross-page Agent selection above one hundred requires a smaller batch", async ({ page }) => {
  await fixture(page, 47, false, 101);
  await page.getByRole("button", { name: "选择全部筛选结果（101 个 Agent）", exact: true }).click();
  await expect(page.getByText("每批最多 100 个 Agent", { exact: false })).toBeVisible();
  const start = page.getByRole("button", { name: "批量升级 Agent", exact: true });
  await expect(start).toBeDisabled();
  await page.locator("#managementNodeRows input[type=checkbox]").first().uncheck();
  await expect(start).toBeEnabled();
});

for (const lost of [true, false]) test(`batch refresh after ${lost ? "lost POST" : "409"} never accepts an old completion or a wrong terminal item`, async ({ page }) => {
  await fixture(page);
  const nodeId = "list_agent_1";
  const initial = runningUpgrade("prior", [nodeId]);
  const done = { ...initial, status: "completed", finishedAt: upgradeTime, currentNodeId: null, items: [
    { ...initial.items[0]!, status: "success", finishedAt: upgradeTime, result: upgradeReceipt(nodeId), runningVersion: "new" },
  ] };
  let writes = 0;
  let reads = 0;
  await page.route("**/api/agent/status", route => route.fulfill({ json: { agents: [{ nodeId, connected: true, agentVersion: "old" }] } }));
  await page.route("**/api/agent/upgrades/batch", route => {
    if (route.request().method() === "POST") {
      writes++;
      return lost ? route.abort("failed") : route.fulfill({ status: 409, json: { code: "BATCH_UPGRADE_RUNNING", error: "任务进行中" } });
    }
    reads++;
    if (reads === 1) return route.fulfill({ json: { job: done } });
    if (reads === 2) return route.fulfill({ json: { job: { ...done, id: "next", items: [{ ...done.items[0]!, runningVersion: "old" }] } } });
    return route.fulfill({ json: { job: done } });
  });
  await page.locator("#managementNodeRows tr").filter({ hasText: "Agent 01" }).getByRole("checkbox").check();
  await page.getByRole("button", { name: "批量升级 Agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  const again = dialog.getByRole("button", { name: "再次批量升级" });
  // The confirmation opens after a fresh status read, after click() can resolve.
  await Promise.all([page.waitForEvent("dialog").then(prompt => prompt.dismiss()), again.click()]);
  await expect(again).toBeEnabled();
  expect(writes).toBe(0);
  const [message] = await Promise.all([
    page.waitForEvent("dialog").then(async prompt => { await prompt.accept(); return prompt.message(); }),
    again.click(),
  ]);
  expect(message).toContain("全部 1 个节点");
  const refresh = dialog.getByRole("button", { name: "刷新状态" });
  await expect(refresh).toBeEnabled();
  await expect(dialog).not.toContainText("成功 1");
  await refresh.click();
  await expect(dialog).toContainText("任务记录不完整");
  await refresh.click();
  await expect(dialog).toContainText("本次提交结果待核实");
  await expect(dialog).not.toContainText("成功 1");
  await expect(dialog.getByRole("button", { name: "开始批量升级" })).toBeEnabled();
  expect(writes).toBe(1);
});

test("closing a loading batch dialog cannot start background status polls from a late read", async ({ page }) => {
  const h = await fixture(page);
  let reads = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/agent/status", route => route.fulfill({ json: { agents: [] } }));
  await page.route("**/api/agent/upgrades/batch", async route => {
    reads++;
    await held;
    await route.fulfill({ json: { job: runningUpgrade("previous", ["list_agent_1"]) } });
  });
  await page.locator("#managementNodeRows tr").filter({ hasText: "Agent 01" }).getByRole("checkbox").check();
  const open = page.getByRole("button", { name: "批量升级 Agent", exact: true });
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  try {
    await open.click();
    await expect.poll(() => reads).toBe(1);
    await expect(dialog.getByRole("button", { name: "开始批量升级" })).toBeDisabled();
    await dialog.getByRole("button", { name: "取消" }).click();
  } finally {
    release();
  }
  await expect(dialog).not.toBeVisible();
  await page.waitForTimeout(2300);
  expect(reads).toBe(1);
  await open.click();
  await expect(dialog).toContainText("升级中");
  await dialog.getByRole("button", { name: "关闭，后台继续" }).click();
  expect(h.errors).toEqual([]);
});

test('keyboard directory clears one filter at a time and reviews selected Agents across pages', async ({ page }) => {
  const h = await fixture(page);
  await page.locator('#resourceNodesTab').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#resourcePeersTab')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#resourceStaticsTab')).toBeFocused();
  await expandFilters(page);
  await page.locator('#resourceFamilyFilter').selectOption('ipv6');
  await page.locator('#resourceStatusFilter').selectOption('disabled');
  await page.getByRole('button', { name: '清除地址族筛选 IPv6', exact: true }).click();
  await expect(page.locator('#resourceFamilyFilter')).toBeFocused();
  await expect(page.locator('#resourceFamilyFilter')).toHaveValue('');
  await expect(page.locator('#resourceStatusFilter')).toHaveValue('disabled');
  await page.locator('#resourceNodesTab').click();
  await page.locator('#managementNodeRows input[type=checkbox]').first().check();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.locator('#managementNodeRows input[type=checkbox]').first().check();
  await page.getByRole('button', { name: '仅看已选', exact: true }).click();
  await expect(page.locator('#managementNodeRows > tr')).toHaveCount(2);
  await expect(page.locator('#managementNodeRows input:checked')).toHaveCount(2);
  await page.getByRole('button', { name: '清除选择', exact: true }).click();
  await expect(page.locator('#managementNodeRows > tr')).toHaveCount(20);
  await expect(page.getByRole('button', { name: '批量升级 Agent', exact: true })).toHaveCount(0);
  expect(h.errors).toEqual([]);
  expect(h.writes).toHaveLength(0);
});

test("快速跳转按 Static 名称或前缀进入只读详情，刷新只保留已授权对象", async ({ page }) => {
  const h = await fixture(page);
  const jump = page.getByRole("dialog", { name: "快速跳转" });
  const open = async (value: string) => {
    await page.keyboard.press("Control+k");
    await jump.locator("input").fill(value);
  };
  await page.locator("#resourceStaticsTab").waitFor();
  await open("list_static_41");
  await jump.locator("input").press("Enter");
  const detail = page.locator(".resource-inspection");
  await expect(detail).toContainText("业务路由 41");
  await expect(detail).toContainText("只读");
  await expect(detail).toContainText("198.18.41.0/24");
  await page.keyboard.press("Escape");
  await open("198.18.41.0/24");
  await jump.locator("input").press("Enter");
  await expect(detail).toContainText("匹配路由");
  await expect(detail).toContainText("blackhole");
  expect(page.url()).not.toContain("198.18.41");
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem("birdbox.location.v1") || "{}"));
  expect(saved).toEqual({ workspace: "resourceWorkspace", tab: "statics", id: "list_static_41" });
  await page.reload();
  await expect(detail).toContainText("业务路由 41");
  await expect(page.locator("#resourceStaticsTab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#staticEditorDialog[open]")).toHaveCount(0);
  h.statics.splice(40, 1);
  await page.reload();
  await expect(page.locator("#toastRegion")).toContainText("已删除或当前无权访问");
  await expect(page.locator("#resourceStaticsTab")).toHaveAttribute("aria-selected", "true");
  await expect(detail).toHaveCount(0);
  await open("203.0.113.178");
  await jump.getByRole("button", { name: /在 Static 中搜索/ }).click();
  await expect(page.locator("#resourceKeyword")).toHaveValue("203.0.113.178");
  await open("203.0.113.178/32");
  await jump.getByRole("button", { name: /查询目标 IP/ }).click();
  const path = page.getByRole("dialog", { name: "查询到目标 IP 的路径" });
  await expect(path.locator("input")).toHaveValue("203.0.113.178");
  expect(h.writes).toEqual([]);
  expect(h.errors).toEqual([]);
});


test("手机 390 首屏完整显示三台节点，展开筛选保留选择和状态", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const h = await fixture(page, 3, false, 1);
  const list = page.locator("#managementNodeRows");
  const nodes = list.locator("tr[data-resource-id]");
  await expect(nodes).toHaveCount(3);
  const toggle = page.locator(".resource-filter-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: /筛选异常资源/ })).toBeInViewport();
  await expect(page.locator("#resourceKeyword")).toBeInViewport();
  await expect(page.locator(".resource-selection-toolbar")).toHaveCount(0);
  await expect(page.locator("#resourceTypeFilter")).not.toBeVisible();
  await page.screenshot({ path: info.outputPath("compact-nodes.png"), animations: "disabled" });
  const bounds = await nodes.evaluateAll(rows => rows.map(row => row.getBoundingClientRect().bottom));
  expect(bounds[2]).toBeLessThanOrEqual(844);
  await list.getByRole("checkbox").check();
  await toggle.click();
  await page.locator("#resourceTypeFilter").selectOption("agent");
  await expect(page.locator(".selection-count")).toContainText("已选 1 个");
  await expect(page.locator(".applied-filters")).toContainText("Agent");
  await toggle.click();
  await expect(toggle).toContainText("1");
  await expect(page.locator(".applied-filters")).toContainText("Agent");
  await expect(list.getByRole("checkbox")).toBeChecked();
  await expect(page.locator("#resourceWorkspace")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expect(h.errors).toEqual([]);
});
