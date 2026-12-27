import { expect, test } from '../helpers/demo-browser.js';

test('OSPF real HTTP topology, independent endpoints, draft reload, reviewed apply, runtime and cleanup', async ({ page }, info) => {
 const errors: string[] = [];
 page.on('pageerror', error => errors.push(error.message));
 page.on('dialog', dialog => dialog.accept());
 const name = `OSPF验收_${info.project.name}_${Date.now()}`;
 let domainId: string | undefined;
 await page.goto('/');
 await page.locator('#authPassword').fill('demo-admin-password');
 await page.locator('#authSubmitButton').click();
 await expect(page.locator('#appMain')).toBeVisible();
 const openWorkspace = async () => {
  await page.locator('#ospfWorkspaceTab').click();
  if (await page.locator('#ospfWarningDialog').isVisible()) await page.getByRole('button', { name: '我已了解风险，继续' }).click();
  await expect(page.getByRole('button', { name: '新建域', exact: true })).toBeEnabled();
 };
 const read = async () => (await page.request.get('/api/ospf')).json();
 const preflight = async () => {
  await page.getByRole('button', { name: '预检配置', exact: true }).click();
  await expect(page.locator('.ospf-preview-dialog')).toBeVisible();
  await expect(page.locator('.ospf-preview-diff-row')).toHaveCount(2);
  await page.getByRole('button', { name: '关闭 OSPF 配置预览', exact: true }).click();
 };
 const apply = async (expectedNodes: string[]) => {
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  const dialog = page.locator('.ospf-apply-dialog');
  await expect(dialog).toBeVisible();
  const changes = expectedNodes.map(id => new RegExp('^' + id + ' · \\+\\d+ / −\\d+ 行$'));
  await expect(dialog.locator('.ospf-apply-node small')).toHaveText(changes);
  const reviewed = await dialog.locator('.ospf-apply-node small').allTextContents();
  await dialog.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect(dialog.locator('.status-success .ospf-apply-node small')).toHaveText(reviewed);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
 };
 try {
  await openWorkspace();
  await page.getByRole('button', { name: '新建域', exact: true }).click();
  await page.getByRole('textbox', { name: 'OSPF 域名称' }).fill(name);
  await page.getByRole('button', { name: '＋ 添加链路', exact: true }).click();
  await page.locator('.ospf-topology-node').filter({ hasText: 'Core Router A' }).click();
  await page.locator('.ospf-topology-node').filter({ hasText: 'Core Router B' }).click();
  const add = page.locator('.ospf-add-link');
  for (const endpoint of ['本端接口', '对端接口']) {
   const select = add.locator('.field').filter({ hasText: endpoint }).locator('select');
   await expect(select).toBeVisible(); await select.selectOption('eth1');
  }
  await add.getByRole('button', { name: '创建链路', exact: true }).click();
  const advanced = page.locator('.ospf-link-advanced');
  await advanced.locator(':scope > summary').click();
  await advanced.getByLabel('Priority', { exact: true }).fill('41');
  const endpoints = advanced.getByRole('group', { name: '正在编辑的 OSPF 端点' });
  const source = endpoints.getByRole('button', { name: 'A Core Router A', exact: true });
  const target = endpoints.getByRole('button', { name: 'B Core Router B', exact: true });
  await expect(source).toHaveAttribute('aria-pressed', 'true');
  await target.click();
  await expect(source).toHaveAttribute('aria-pressed', 'false');
  await expect(target).toHaveAttribute('aria-pressed', 'true');
  await advanced.getByLabel('Priority', { exact: true }).fill('52');
  for (const node of ['Core Router A', 'Core Router B']) {
   await page.locator('.ospf-topology-node').filter({ hasText: node }).click();
   await page.getByLabel('OSPFv3 · IPv6', { exact: true }).check();
  }
  const before = await read();
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect.poll(async () => (await read()).domains.some((d: any) => d.name === name)).toBe(true);
  let stored = await read();
  domainId = stored.domains.find((d: any) => d.name === name).id;
  expect(stored.inventory.ospfDomains).toEqual(before.inventory.ospfDomains);
  expect(stored.inventoryRevision).toBe(before.inventoryRevision);
  await page.reload(); await openWorkspace();
  await page.locator('.ospf-domain-picker select').selectOption(domainId!);
  await expect(page.getByRole('textbox', { name: 'OSPF 域名称' })).toHaveValue(name);
  await page.route('**/api/ospf/preview', async route => {
   const response = await route.fetch();
   const result = await response.json();
   await route.fulfill({ response, json: { ...result, configs: result.configs.slice(0, 1) } });
  }, { times: 1 });
  await page.getByRole('button', { name: '预检配置', exact: true }).click();
  await expect(page.locator('.ospf-preview-dialog')).toContainText('节点预检结果不完整');
  await page.getByRole('button', { name: '关闭 OSPF 配置预览', exact: true }).click();
  await expect(page.locator('.ospf-preview-dialog').getByRole('button', { name: '查看应用计划', includeHidden: true })).toHaveCount(0);
  await preflight();
  stored = await read(); expect(stored.inventory.ospfDomains).toEqual(before.inventory.ospfDomains);
  await apply(['core_a', 'core_b']);
  stored = await read();
  const applied = stored.inventory.ospfDomains.find((d: any) => d.id === domainId);
  expect(applied.nodeConfigs.every((c: any) => c.versions.includes('ospfv3'))).toBe(true);
  expect(applied.links[0].localOptions.priority).toBe(41);
  expect(applied.links[0].remoteOptions.priority).toBe(52);
  await page.locator('.ospf-topology-node').filter({ hasText: 'Core Router A' }).click();
  const cards = page.locator('.ospf-inspector-runtime-summary .runtime-summary-card');
  await expect(cards.nth(2)).toContainText('1'); await cards.nth(2).click();
  const runtime = page.locator('.ospf-runtime-dialog');
  await expect(runtime).toContainText('OSPFv2 协议 · 运行中');
  await expect(runtime).toContainText('OSPFv3 协议 · 运行中');
  await expect(runtime).toContainText('Area 0.0.0.0');
  await runtime.getByRole('button', { name: '关闭 OSPF 运行详情' }).click();
  await cards.nth(0).click(); await expect(runtime).toContainText('Full/PtP');
  await runtime.getByRole('button', { name: '关闭 OSPF 运行详情' }).click();
  await cards.nth(1).click(); await expect(runtime).toContainText('2001:db8:10::/48');
  await runtime.getByRole('button', { name: '关闭 OSPF 运行详情' }).click();
  for (const enabled of [false, true]) {
   await page.getByLabel('启用 OSPF', { exact: true }).setChecked(enabled);
   await preflight(); await apply(['core_a']);
   const current = (await read()).inventory.ospfDomains.find((d: any) => d.id === domainId);
   expect(current.nodeConfigs.find((c: any) => c.nodeId === 'core_a').enabled).toBe(enabled);
   const r = await (await page.request.get(`/api/ospf/${domainId}/runtime`)).json();
   expect(r.nodes.find((n: any) => n.nodeId === 'core_a').runtime.v2.protocol.state).toBe(enabled ? 'up' : 'not_configured');
   await page.locator('.ospf-topology-node').filter({ hasText: 'Core Router A' }).click();
  }
  await page.getByRole('button', { name: '删除域', exact: true }).click();
  await expect.poll(async () => (await read()).domains.some((d: any) => d.id === domainId)).toBe(false);
  expect(errors).toEqual([]);
 } finally {
  const leftover = domainId ?? (await read()).domains.find((d: any) => d.name === name)?.id;
  if (leftover) {
   const current = await read();
   if (current.domains.some((d: any) => d.id === leftover)) {
    const response = await page.request.delete(`/api/ospf/${leftover}`, { data: { inventoryRevision: current.inventoryRevision } });
    expect(response.ok()).toBe(true);
   }
  }
  await page.request.post('/api/auth/logout');
 }
});

test("双栈示例的 Cost 变更按节点分段展示，恢复原值无需下发", async ({ page }, info) => {
  test.skip(!info.config.metadata.isolatedDemo, "仅在临时双栈样例中检查固定的节点和开销");
  await page.goto("/");
  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  await page.locator("#ospfWorkspaceTab").click();
  if (await page.locator("#ospfWarningDialog").isVisible()) {
    await page.getByRole("button", { name: "我已了解风险，继续" }).click();
  }
  const inventory = async () => (await (await page.request.get("/api/ospf")).json()).inventoryRevision;
  const before = await inventory();
  await page.getByRole("button", { name: /编辑 core_b 到 edge_c 的 OSPF/ }).click();
  const cost = page.locator(".ospf-link-editor input[type=number]").first();
  await expect(cost).toHaveValue("25");
  const check = page.getByRole("button", { name: "预检配置", exact: true });
  const preview = page.getByRole("dialog", { name: "OSPF 配置预览" });
  await cost.fill("35");
  await check.press("Enter");
  await expect(preview).toContainText("检查 3 台 · 更新 2 台");
  await expect(preview.getByRole("button", { name: /^Core Router A/ })).toContainText("不更新");
  await expect(preview.getByRole("button", { name: /^Core Router B/ })).toContainText("+2 / −2");
  await expect(preview.getByRole("button", { name: /^Edge Router C/ })).toContainText("+1 / −1");
  await expect(preview.locator(".preview-source")).toContainText("cost 25");
  await expect(preview.locator(".configuration-diff .addition")).toHaveCount(2);
  await preview.screenshot({ path: info.outputPath("ospf-cost-review.png"), animations: "disabled" });
  const expand = preview.getByRole("button", { name: /展开 .* 行未变配置/ }).first();
  await expand.click();
  await expect(preview.locator(".configuration-diff .unchanged")).toBeVisible();
  await preview.getByRole("button", { name: "查看应用计划" }).click();
  const plan = page.locator(".ospf-apply-dialog");
  await expect(plan.locator(".ospf-apply-row")).toHaveCount(2);
  await expect(plan).not.toContainText("Core Router A");
  await plan.getByRole("button", { name: "取消" }).click();
  await expect(plan).toBeHidden();
  await expect(check).toBeFocused();
  await cost.fill("25");
  await check.click();
  await expect(preview).toContainText("检查 3 台 · 更新 0 台");
  await expect(preview.getByRole("button", { name: "查看应用计划" })).toHaveCount(0);
  await preview.getByRole("button", { name: "完成" }).click();
  expect(await inventory()).toBe(before);
  await page.request.post("/api/auth/logout");
});
