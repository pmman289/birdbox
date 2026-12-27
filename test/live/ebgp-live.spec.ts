import {expect,test} from '../helpers/demo-browser.js';
test.afterEach(async({page})=>{await page.request.post('/api/auth/logout');});
test('eBGP real HTTP peer create → preview → reviewed apply → refresh/edit → protocol/routes → stop/re-enable → remove and delete peer',async({page},info)=>{
 page.on('dialog',d=>d.accept());const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto('/');await page.locator('#authPassword').fill('demo-admin-password');await page.locator('#authSubmitButton').click();await expect(page.locator('#nodeSelect')).toContainText('Core');await page.locator('#nodeSelect').selectOption('core_a');await expect(page.locator('#refreshButton')).toBeEnabled();
 await page.locator('#resourceWorkspaceTab').click();await page.locator('#resourcePeersTab').click();await page.getByRole('button',{name:'+ 添加 Peer',exact:true}).click();
 const name=`acceptance_ebgp_${info.project.name}_${Date.now()}`;await page.locator('#peerEditorName').fill(name);await page.locator('#peerEditorAddress').fill('10.10.0.77');await page.locator('#peerEditorAsn').fill('64515');await page.locator('#savePeerButton').click();await expect(page.locator('#peerDialog')).not.toBeVisible();
 await page.locator('#sessionWorkspaceTab').click();await page.locator('#protocolName').fill(name);await page.locator('#sessionEditorApp [data-field=localAsn] input').fill('64512');const local=page.locator('#sessionEditorApp [data-field=localAddress] input');await local.fill('10.10.0.11');
 const before=(await(await page.request.get('/api/dashboard?nodeId=core_a')).json()).inventory;
 await expect(page.getByRole('button',{name:'预检配置',exact:true})).toBeEnabled();await page.getByRole('button',{name:'预检配置',exact:true}).click();await expect(page.locator('.session-change-summary')).toBeVisible();expect((await(await page.request.get('/api/dashboard?nodeId=core_a')).json()).inventory).toEqual(before);await expect(page.getByTestId('session-draft-state')).toHaveText('有未应用修改');
 async function apply(){await expect(page.getByRole('button',{name:'应用会话变更',exact:true})).toBeEnabled();await page.getByRole('button',{name:'应用会话变更',exact:true}).click();await expect(page.getByRole('dialog',{name:'应用节点会话配置'})).toBeVisible();await page.getByRole('button',{name:'确认应用',exact:true}).click();await expect(page.getByRole('dialog',{name:'应用节点会话配置'})).not.toBeVisible();await expect(page.getByTestId('session-draft-state')).toHaveText('已保存配置');}
 await apply();await page.locator('#refreshButton').click();await expect(page.locator('#refreshButton')).toBeEnabled();await expect(page.locator('#protocolName')).toHaveValue(name);await expect(page.getByTestId('session-draft-state')).toHaveText('已保存配置');
 await page.getByRole('button',{name:`查看 ${name} 的协议状态详情，`}).click();await expect(page.locator('.protocol-details-output')).toContainText('Established');await page.getByRole('button',{name:'关闭协议详情',exact:true}).click();
 await page.getByRole('button',{name:`查看 ${name} 的路由明细，导入 / 导出`}).click();await expect(page.getByRole('dialog',{name:`${name} 路由`,exact:true})).toContainText('198.51.100.0/24');await page.getByRole('group',{name:'路由地址族'}).getByRole('button',{name:'IPv6',exact:true}).click();await expect(page.getByRole('dialog',{name:`${name} 路由`,exact:true})).toContainText('2001:db8:10::/48');await page.getByRole('button',{name:'关闭路由详情',exact:true}).click();
 await expect(page.getByRole('dialog', { name: `${name} 路由`, exact: true })).toBeHidden();
 await local.fill('10.10.0.15');await page.locator('#refreshButton').click();await expect(page.locator('#refreshButton')).toBeEnabled();await expect(local).toHaveValue('10.10.0.15');await apply();
 for(const enabled of[false,true]){await page.locator('.session-enabled-row').click();await apply();const d=(await(await page.request.get('/api/dashboard?nodeId=core_a')).json()).inventory;expect(d.sessions.find((s:any)=>s.protocolName===name).enabled).toBe(enabled);}
 await page.getByRole('button',{name:'移除当前会话',exact:true}).click();await expect(page.getByRole('button',{name:'移除当前会话',exact:true})).toHaveCount(0);await page.locator('#resourceWorkspaceTab').click();await page.locator('#resourcePeersTab').click();await page.getByRole('button',{name:`编辑 Peer ${name}`,exact:true}).click();await page.locator('#deletePeerButton').click();await expect(page.locator('#peerDialog')).not.toBeVisible();
 const final=(await(await page.request.get('/api/dashboard?nodeId=core_a')).json()).inventory;expect(final.peers.some((p:any)=>p.name===name)).toBe(false);expect(final.sessions.some((s:any)=>s.protocolName===name)).toBe(false);expect(errors).toEqual([]);
});

test("从已有导出列表排查清单内外的目标，分别核对本地与模拟导出", async ({ page }, info) => {
  test.skip(!info.config.metadata.isolatedDemo, "只在临时示例库存中修改导出规则");
  await page.goto("/");
  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#protocolName")).toHaveValue("demo_ebgp_0");
  const exports = page.locator("#sessionEditorApp [data-family=ipv4] .channel-policy-disclosure").nth(1);
  await exports.locator("summary").click();
  await exports.locator(".policy-form-fields select").first().selectOption("cidr");
  await exports.locator('[id$="-exportDefineId"]').selectOption("demo_static_prefixes");
  await page.getByRole("button", { name: "应用会话变更", exact: true }).click();
  const review = page.getByRole("dialog", { name: "应用节点会话配置" });
  await expect(review).toContainText("demo_static_prefixes");
  await review.getByRole("button", { name: "确认应用", exact: true }).click();
  await expect(page.getByTestId("session-draft-state")).toHaveText("已保存配置");
  await page.getByRole("button", { name: /查看 上联示例.*的路由明细/ }).click();
  const dialog = page.locator("#routeDetailsApp dialog");
  await dialog.getByRole("button", { name: "导出", exact: true }).click();
  // The fourth prefix is present in the Define, but disabled on the source Static.
  await expect(dialog.locator(".route-entry")).toHaveCount(3);
  await expect(dialog).toContainText("协议统计 3 条");
  await dialog.getByText("按目标排查导出", { exact: true }).click();
  const panel = dialog.getByRole("region", { name: "导出排查" });
  const input = panel.getByLabel("排查目标 IP 或 CIDR");
  const run = panel.getByRole("button", { name: "排查导出" });
  await input.fill("198.19.1.77/24");
  await run.click();
  await expect(panel).toContainText("198.19.1.0/24 命中条目 198.19.1.0/24");
  await expect(panel).toContainText("模拟导出查询有匹配");
  await expect(panel).toContainText("独立对端");
  await panel.screenshot({ path: info.outputPath("export-allowed.png"), animations: "disabled" });
  await input.fill("203.0.113.0/24");
  await run.click();
  await expect(panel).toContainText("本地表 · master4 · 包含目标前缀");
  await expect(panel).toContainText("203.0.113.0/24 未命中清单");
  await expect(panel).toContainText("导出查询 · demo_ebgp_0 · 本次目标查询未匹配");
  await expect(panel).not.toContainText("模拟导出查询有匹配");
  await panel.screenshot({ path: info.outputPath("export-not-listed.png"), animations: "disabled" });
  await page.getByRole("button", { name: "关闭路由详情", exact: true }).click();
  await page.locator("#auditWorkspaceTab").click();
  await page.locator(".audit-more summary").click();
  await expect(page.locator("#auditNodes option[value=core_a]")).toHaveAttribute("label", "Core Router A");
  await page.getByLabel("节点 ID", { exact: true }).fill("core_a");
  await page.locator(".audit-query input").fill("demo_ebgp_0");
  const results = page.waitForResponse(res =>
    res.url().includes("/api/audit/page?") && new URL(res.url()).searchParams.get("search") === "demo_ebgp_0");
  await page.getByRole("button", { name: "查询", exact: true }).click();
  const { events } = await (await results).json();
  expect(events.map((event: { path: string }) => event.path)).toEqual(expect.arrayContaining([
    "/api/sessions/preview", "/api/sessions/apply",
  ]));
  for (const entry of events) {
    expect(entry.protocolName).toBe("demo_ebgp_0");
    expect(entry.objectId).toBe("demo_ebgp_session_0");
    expect(entry.nodeIds).toEqual(["core_a"]);
  }
  await expect(page.locator(".audit-row").first()).toContainText("demo_ebgp_0");
});

test("先拒绝 RPKI 无效路由再放行，顺序错误时不得确认下发", async ({ page }, info) => {
  test.skip(!info.config.metadata.isolatedDemo, "只使用临时示例中的 ROA 表和节点");
  page.on("dialog", d => d.accept());
  await page.goto("/");
  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#protocolName")).toHaveValue("demo_ebgp_0");
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourceFunctionsTab").click();
  await page.getByRole("button", { name: /添加 Function/ }).click();
  const dialog = page.locator("#policyResourceDialog");
  await dialog.locator("#policyResourceLabel").fill("拒绝无效来源");
  await dialog.locator("#policyResourceName").fill("east_invalid");
  await dialog.locator("#policyResourceSource").fill("function east_invalid() { return roa_check(DEMO_RTR4, net, bgp_path.last) = ROA_INVALID; }");
  await dialog.getByText("指定节点", { exact: true }).first().click();
  await dialog.getByText("Core Router A", { exact: true }).first().click();
  await dialog.getByRole("button", { name: "预检并查看变更" }).click();
  await dialog.getByRole("button", { name: "确认应用", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.locator("#sessionWorkspaceTab").click();
  const imports = page.locator("#sessionEditorApp [data-family=ipv4] .channel-policy-disclosure").first();
  if (!await imports.getByLabel("可用 Function").isVisible()) await imports.locator("summary").click();
  await imports.getByLabel("可用 Function").selectOption({ index: 1 });
  await imports.getByRole("button", { name: "添加 Function", exact: true }).click();
  await imports.getByLabel(/命中动作/).selectOption("reject");
  await imports.getByRole("button", { name: "下移策略步骤" }).first().click();
  await expect(imports).toContainText("无条件接受");
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().includes("/sessions/apply")) writes.push(req.url());
  });
  const apply = page.getByRole("button", { name: "应用会话变更", exact: true });
  const review = page.getByRole("dialog", { name: "应用节点会话配置" });
  await apply.click();
  await expect(page.locator(".session-form-error")).toContainText("无条件接受");
  await expect(review).toBeHidden();
  await imports.screenshot({ path: info.outputPath("unreachable-rule.png"), animations: "disabled" });
  await imports.getByRole("button", { name: "将系统策略移至末尾" }).click();
  await apply.click();
  await expect(review).toBeVisible();
  await review.locator("summary").filter({ hasText: "查看配置差异" }).click();
  await expect(review.locator("pre").first()).toContainText(/east_invalid\(\)[\s\S]*?reject;[\s\S]*?accept;/);
  await review.getByRole("button", { name: "取消", exact: true }).click();
  expect(writes).toEqual([]);
});
