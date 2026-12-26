import { test, expect, type Page } from "@playwright/test";

async function signIn(page: Page) {
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(登录 Birdbox|设置管理密码)$/);
  const scripts = await page.evaluate(() => performance.getEntriesByType("resource").map(item => item.name));
  expect(scripts.some(url => /\/(ConsoleShell|OspfWorkspace|IbgpWorkspace|ResourceWorkspace|pinyin|AuditWorkspace)-/.test(url))).toBe(false);
  const password = "playwright-admin-password";
  await page.locator("#authPassword").fill(password);
  if (await title.textContent() === "设置管理密码") await page.locator("#authConfirmation").fill(password);
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#sessionEditorApp #protocolName")).toHaveValue("e2e_peer");
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

test("失败操作从已登录账户追踪到审计详情，退出后不保留", async ({ page }, testInfo) => {
  const problems: string[] = [];
  page.on("pageerror", error => problems.push(error.message));
  await signIn(page);
  await page.locator("#accountButton").click();
  await page.locator("#currentPassword").fill("incorrect-test-form-value");
  for (const id of ["#newPassword", "#newPasswordConfirmation"]) await page.locator(id).fill("not-committed-in-this-test");
  const response = page.waitForResponse(res => res.url().endsWith("/api/auth/password"));
  await page.locator("#savePasswordButton").click();
  const failed = await response;
  expect(failed.status()).toBe(403);
  const requestId = failed.headers()["x-request-id"]!;
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page.locator("#passwordError")).toContainText("当前密码不正确");
  await page.locator('#passwordDialog [data-close="passwordDialog"]').click();
  await expect(page.locator("#currentPassword")).toHaveValue("");
  await page.keyboard.press("Control+k");
  const jump = page.getByRole("dialog", { name: "快速跳转" });
  await jump.locator("input").fill("审计");
  await jump.locator("input").press("Enter");
  await expect(page.locator("#auditWorkspace")).toBeVisible();
  await page.locator(".audit-lookup").click();
  const query = page.getByRole("searchbox", { name: "接口路径或请求编号" });
  await expect(query).toHaveValue(requestId);
  const event = page.locator(".audit-row");
  await expect(event).toHaveCount(1);
  await expect(event).toContainText("管理员");
  await expect(event).toContainText("失败 · 403");
  await event.click();
  const detail = page.getByRole("dialog", { name: "更新管理密码" });
  await expect(detail).toContainText(requestId);
  await expect(detail).toContainText("/api/auth/password");
  await expect(detail).not.toContainText("incorrect-test-form-value");
  await expect(detail).not.toContainText("not-committed-in-this-test");
  await page.screenshot({ path: testInfo.outputPath("audit-detail.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(event).toBeFocused();
  await query.fill("no-matching-event-for-this-query");
  await query.press("Enter");
  await expect(page.locator(".audit-empty")).toContainText("没有符合条件");
  await page.locator(".audit-filters").getByRole("button", { name: "重置" }).click();
  await expect(page.locator(".audit-row").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: testInfo.outputPath("audit-results.png"), animations: "disabled" });
  await page.locator("#logoutButton").click();
  await expect(page.locator("#auditWorkspace")).toHaveCount(0);
  await expect(page.locator("#authTitle")).toHaveText("登录 Birdbox");
  expect((await page.request.get("/api/audit/page")).status()).toBe(401);
  expect(problems).toEqual([]);
});

test("审计游标翻页不重复，短暂中断后可恢复", async ({ page }) => {
  await signIn(page);
  for (let i = 0; i < 26; i++) {
    const validation = await page.request.post("/api/defines/preview", { data: {} });
    expect(validation.status()).toBeGreaterThanOrEqual(400);
    expect(validation.status()).toBeLessThan(500);
  }
  await page.locator("#auditWorkspaceTab").click();
  const grid = page.locator(".audit-results");
  await expect(grid.locator(".audit-row")).toHaveCount(25);
  await page.locator(".audit-filters input").fill("/api/defines/preview");
  await page.locator(".audit-filters button[type=submit]").click();
  await expect(grid.locator(".audit-row").last()).toContainText("预检 Define");
  const more = page.getByRole("button", { name: "下一页" });
  await expect(more).toBeEnabled();
  await page.request.post("/api/defines/preview", { data: {} });
  const next = page.waitForRequest(request => request.url().includes("/api/audit/page?") && request.url().includes("before="));
  await more.click();
  const cursor = new URL((await next).url()).searchParams.get("before")!;
  await expect(page.locator(".audit-pagination")).toContainText("第 2 页");
  const ids = await page.request.get("/api/audit/page?search=/api/defines/preview&before=" + cursor);
  const rest = await ids.json();
  expect(rest.events.length).toBeGreaterThanOrEqual(1);
  expect(rest.events.every((row: { id: string }) => BigInt(row.id) < BigInt(cursor))).toBe(true);
  await page.getByRole("button", { name: "上一页" }).click();
  await expect(page.locator(".audit-pagination")).toContainText("第 1 页");
  await page.route("**/api/audit/page?**", route => route.abort("connectionreset"), { times: 1 });
  await page.getByRole("button", { name: "刷新记录" }).click();
  await expect(page.locator(".audit-log [role=alert]")).toContainText("保留上一次");
  await expect(grid.locator(".audit-row")).toHaveCount(25);
  await page.getByRole("button", { name: "重试查询" }).click();
  await expect(page.locator(".audit-log [role=alert]")).toHaveCount(0);
  await expect(page.locator(".audit-pagination")).toContainText("第 1 页");
});
