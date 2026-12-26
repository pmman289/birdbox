import { expect, test } from "@playwright/test";
import { signIn } from "./session";
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });

test("Vue 认证壳完成认证、退出和重新登录", async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  const topologyReads: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/ibgp-domains" || path === "/api/ospf") topologyReads.push(path);
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/");

  const authView = page.locator("#authView");
  await expect(authView).toBeVisible();
  const authTitle = page.locator("#authTitle");
  await expect(authTitle).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.screenshot({ path: testInfo.outputPath("auth-shell.png"), fullPage: true });

  const initialTheme = await page.locator("html").getAttribute("data-theme");
  await page.locator("#authView [data-theme-toggle]").click();
  await expect.poll(() => page.locator("html").getAttribute("data-theme")).not.toBe(initialTheme);

  const password = "playwright-admin-password";
  await page.locator("#authPassword").fill(password);
  if (await authTitle.textContent() === "设置管理密码") {
    await page.locator("#authConfirmation").fill(password);
  }
  await page.locator("#authSubmitButton").click();

  await expect(page.locator("#appHeader")).toBeVisible();
  await expect(page.locator("#appMain")).toBeVisible();
  await expect(authView).toBeHidden();
  await expect(page.locator("#authPassword")).toHaveValue("");
  await expect(page.locator("#globalState")).not.toHaveText("正在连接");
  await expect(page.locator("#dashboardOverviewApp #ebgpOverviewTitle")).toHaveText("Peer 会话总览");
  await expect(page.locator("#dashboardOverviewApp #nodeSelect")).toContainText("E2E Router");
  await expect(page.locator("#dashboardOverviewApp .ebgp-peer-list-panel")).toBeVisible();
  const peerRow = page.locator("#dashboardOverviewApp .ebgp-peer-row").filter({ hasText: "Documentation Peer With An Intentionally Long Remote Name" });
  await expect(peerRow).toBeVisible();
  const peerNameLayout = await peerRow.locator("strong").evaluate((element) => ({
    clipped: element.scrollHeight > element.clientHeight,
    lineClamp: getComputedStyle(element).webkitLineClamp,
  }));
  expect(peerNameLayout.clipped).toBe(false);
  expect(peerNameLayout.lineClamp).toBe("none");
  await expect(page.locator("#dashboardOverviewApp .ebgp-peer-detail-panel")).toContainText("Documentation Peer With An Intentionally Long Remote Name");
  await expect(page.locator("#dashboardRuntimeApp .protocol-table-wrap")).toContainText("e2e_peer");
  await expect(page.locator("#sessionEditorApp #protocolName")).toHaveValue("e2e_peer");
  await expect(page.locator('#sessionEditorApp [data-field="localAsn"] input')).toHaveValue("64512");
  let sessionPreviewRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/sessions/preview") sessionPreviewRequests += 1;
  });
  const localAddress = page.locator('#sessionEditorApp [data-field="localAddress"] input');
  await localAddress.fill("192.0.2.10");
  await expect.poll(() => sessionPreviewRequests).toBeGreaterThan(0);
  await expect(localAddress).toBeFocused();
  await page.locator("#ospfWorkspaceTab").click();
  const warning = page.locator("#ospfWarningDialog");
  await expect(warning).toBeVisible();
  await warning.getByRole("button", { name: "返回" }).click();
  await expect(localAddress).toHaveValue("192.0.2.10");
  await expect(page.getByTestId("session-draft-state")).toHaveText("有未应用修改");
  expect(topologyReads).toEqual([]);
  await page.locator("#dashboardRuntimeApp #localConfigTab").click();
  await expect(page.locator("#dashboardRuntimeApp #localConfig")).toContainText("local 192.0.2.10");
  await page.locator("#sessionEditorApp .afi-tab").filter({ hasText: "IPv6" }).click();
  await expect(page.locator("#sessionEditorApp .afi-channel-panel.active")).toContainText("IPv6 Channel");
  await page.locator('#sessionEditorApp .afi-channel-panel.active .channel-policy-disclosure').first().locator('summary').click();
  await page.locator("#sessionEditorApp .afi-channel-panel.active .compact-action-button").first().click();
  await expect(page.locator("#sessionEditorApp .policy-action-dialog")).toBeVisible();
  await page.locator("#sessionEditorApp .policy-action-dialog .secondary-button").click();
  await page.locator("#dashboardRuntimeApp #eventLogTab").click();
  await expect(page.locator("#dashboardRuntimeApp #eventLog")).toHaveClass(/active/);
  await page.locator("#eventLogTab").press("ArrowRight");
  await expect(page.locator("#localConfigTab")).toBeFocused();
  await page.locator("#localConfigTab").press("ArrowLeft");
  await expect(page.locator("#eventLogTab")).toBeFocused();
  await page.locator("#dashboardRuntimeApp #localConfigTab").click();
  await expect(page.locator("#dashboardRuntimeApp #localConfig")).toHaveClass(/active/);
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#resourceWorkspaceTab").click();
  await expect(page.locator("#managementNodeRows")).toContainText("E2E Router");
  await page.getByRole("button", { name: "编辑节点 E2E Router" }).click();
  await expect(page.locator("#nodeDialog")).toBeVisible();
  await page.locator('#nodeDialog [data-close="nodeDialog"]').click();
  await page.locator("#resourceDefinesTab").click();
  await expect(page.locator("#managementDefineRows")).toContainText("e2e_peer CIDRs");
  await page.locator("#sessionWorkspaceTab").click();
  await page.screenshot({ path: testInfo.outputPath("application-shell.png"), fullPage: true });

  await page.locator("#logoutButton").click();
  await expect(authView).toBeVisible();
  await expect(page.locator("#authTitle")).toHaveText("登录 Birdbox");
  await expect(page.locator("#appMain, #passwordDialog, #nodeDialog")).toHaveCount(0);

  await page.locator("#authPassword").fill(password);
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appHeader")).toBeVisible();
  await expect(authView).toBeHidden();
  await expect(page.locator("#sessionEditorApp #protocolName")).toHaveValue("e2e_peer");
  await expect(localAddress).not.toHaveValue("192.0.2.10");
  expect(pageErrors).toEqual([]);
});

test("账户列表加载失败会隐藏空状态，注销后复查失败则锁定旧记录直到重读", async ({ page }) => {
  await signIn(page);
  const current = { id: "current", address: "127.0.0.1", userAgent: "此浏览器", createdAt: 1, expiresAt: Date.now() + 60_000, current: true };
  let reads = 0;
  let writes = 0;
  await page.route("**/api/auth/sessions", async route => {
    reads++;
    if (reads === 1 || reads === 3) return route.abort("connectionreset");
    const other = { ...current, id: "former", userAgent: "已注销的另一台设备", current: false };
    return route.fulfill({ json: { sessions: reads === 2 ? [current, other] : [current] } });
  });
  await page.route("**/api/auth/sessions/former", route => {
    expect(route.request().method()).toBe("DELETE");
    writes++;
    return route.fulfill({ json: { ok: true, current: false } });
  });
  await page.locator("#accountButton").click();
  const panel = page.locator(".account-session-section");
  const reload = panel.getByRole("button", { name: "重新加载" });
  await expect(panel).toContainText("加载失败");
  await expect(panel).not.toContainText("没有有效登录会话");
  await reload.click();
  const revoke = panel.getByRole("button", { name: "注销", exact: true });
  await expect(revoke).toBeEnabled();
  page.once("dialog", dialog => dialog.accept());
  await revoke.click();
  await expect(panel).toContainText("列表可能已过期");
  await expect(panel).toContainText("上次读取的记录");
  await expect(revoke).toBeDisabled();
  await expect(panel.getByRole("button", { name: "注销其他会话" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "退出此会话" })).toBeDisabled();
  await reload.click();
  await expect(revoke).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "退出此会话" })).toBeEnabled();
  expect(writes).toBe(1);
});
