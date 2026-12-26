import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session";

test.use({ trace: "off" });

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

async function editSession(page: Page) {
  await signIn(page);
  const input = page.locator("#sessionEditorApp #protocolName");
  await expect(input).toHaveValue("e2e_peer");
  await input.fill("keep_this_draft");
  return input;
}

test("异常认证心跳保留草稿，明确过期后才返回登录", async ({ page }) => {
  const draft = await editSession(page);
  let expired = false;
  await page.route("**/api/auth/status", route => route.fulfill({
    json: expired ? { configured: true, authenticated: false } : {},
  }));
  const check = async () => {
    const response = page.waitForResponse(r => r.url().endsWith("/api/auth/status"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await response;
  };
  await check();
  await expect(page.locator(".dashboard-alert")).toContainText("登录状态响应不完整");
  await expect(draft).toHaveValue("keep_this_draft");
  expired = true;
  await check();
  await expect(page.locator("#authTitle")).toHaveText("登录 Birdbox");
  await expect(page.locator("#appMain")).toHaveCount(0);
});

test("账户页退出须核对草稿，拒绝时保留会话和未提交内容", async ({ page }) => {
  const draft = await editSession(page);
  await page.locator("#accountButton").click();
  const prompts: string[] = [];
  let writes = 0;
  page.on("dialog", async dialog => {
    prompts.push(dialog.message());
    if (prompts.length === 1) await dialog.accept();
    else await dialog.dismiss();
  });
  page.on("request", request => {
    if (request.method() === "DELETE" && request.url().includes("/api/auth/sessions/")) writes++;
  });
  await page.getByRole("button", { name: "退出此会话" }).click();
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("未应用修改");
  await page.locator('#passwordDialog [data-close="passwordDialog"]').click();
  await expect(draft).toHaveValue("keep_this_draft");
  expect(writes).toBe(0);
});

test("丢失改密或退出回执时禁止误报成功", async ({ page }) => {
  await signIn(page);
  await page.route("**/api/auth/password", route => route.fulfill({ status: 200, body: "" }));
  await page.route("**/api/auth/logout", route => route.fulfill({ json: {} }));
  await page.locator("#accountButton").click();
  await page.locator("#currentPassword").fill("fixture-form-only");
  for (const key of ["#newPassword", "#newPasswordConfirmation"]) await page.locator(key).fill("not-submitted-to-controller");
  await page.locator("#savePasswordButton").click();
  await expect(page.locator("#passwordError")).toContainText("无法确认密码是否已更新");
  await expect(page.locator("#newPassword")).toHaveValue("");
  await page.locator('#passwordDialog [data-close="passwordDialog"]').click();
  await page.locator("#logoutButton").click();
  await expect(page.locator("#toastRegion")).toContainText("无法确认账号变更结果");
  await expect(page.locator("#appMain")).toBeVisible();
});

test("Peer 被创建后网关丢失回执，核对同一 ID 并转入编辑，删除后不重复删除", async ({ page }) => {
  await signIn(page);
  const name = "Peer receipt " + test.info().project.name;
  let candidateId = "";
  let creates = 0;
  let deletes = 0;
  await page.route("**/api/nodes/*/peers", async route => {
    creates++;
    candidateId = route.request().postDataJSON().candidateId;
    const ack = await route.fetch();
    expect(ack.status()).toBe(201);
    expect((await ack.json()).peer.id).toBe(candidateId);
    await route.fulfill({ status: 504, json: { error: "test gateway timeout" } });
  });
  try {
    await page.locator("#resourceWorkspaceTab").click();
    await page.locator("#resourcePeersTab").click();
    await page.locator("#resource-peers .primary-button").click();
    const dialog = page.locator("#peerDialog");
    await dialog.locator("#peerEditorName").fill(name);
    await dialog.locator("#peerEditorAddress").fill("192.0.2.198");
    await dialog.locator("#peerEditorAsn").fill("64519");
    await dialog.locator("#savePeerButton").click();
    const compare = dialog.getByRole("button", { name: "加载最新版本并对比" });
    await expect(compare).toBeVisible();
    await expect(dialog.locator("#savePeerButton")).toBeDisabled();
    await compare.click();
    await expect(dialog.getByLabel("库存冲突对比")).toContainText(candidateId);
    await dialog.getByRole("button", { name: "保留草稿，继续编辑" }).click();
    await expect(page.locator("#peerDialogTitle")).toContainText("编辑外部 Peer");
    await expect(dialog.locator("#peerEditorName")).toHaveValue(name);
    await page.route("**/api/peers/" + candidateId, async route => {
      if (route.request().method() !== "DELETE") return route.fallback();
      deletes++;
      expect((await route.fetch()).status()).toBe(200);
      await route.abort();
    });
    page.once("dialog", dialog => dialog.accept());
    await dialog.locator("#deletePeerButton").click();
    await compare.click();
    await expect(dialog.getByLabel("库存冲突对比")).toContainText("记录已删除");
    await expect(dialog.locator("#deletePeerButton")).toBeDisabled();
    expect(creates).toBe(1);
    expect(deletes).toBe(1);
  } finally {
    if (candidateId && !deletes) await page.request.delete("/api/peers/" + candidateId);
  }
});
