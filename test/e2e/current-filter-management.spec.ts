import { reviewHeaders, deploymentReport } from "./review-fixtures";
import { expect, test, type Page } from "@playwright/test";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

async function authenticate(page: Page): Promise<void> {
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.locator("#authPassword").fill("playwright-admin-password");
  if ((await title.textContent()) === "设置管理密码") {
    await page.locator("#authConfirmation").fill("playwright-admin-password");
  }
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
}

test("当前项 Filter 代码输入可进入 eBGP 预检且不要求共享 Filter", async ({ page }) => {
  let previewBody: Record<string, any> | undefined;
  await page.route("**/api/sessions/preview", async (route) => {
    previewBody = route.request().postDataJSON() as Record<string, any>;
    await route.fulfill({ headers: reviewHeaders(route),
      json: {
        valid: true,
        inventoryRevision: previewBody.inventoryRevision ?? 1,
        previewId: "current-filter-preview",
        candidateHash: "current-filter-hash",
        previousConfig: "",
        diff: "+ inline filter",
        config: "protocol bgp e2e_peer { ipv4 { import filter { accept; reject; }; }; }",
        sessionConfig: "protocol bgp e2e_peer {}",
        session: { ...previewBody, id: "session_e2e" },
        events: [],
        validation: { ok: true, stdout: "Syntax OK", stderr: "" },
      },
    });
  });
  // The real fixture contains an unreachable SSH node. Keep the browser flow
  // focused on policy editing instead of waiting on its interface discovery.
  await page.route("**/api/nodes/*/interfaces", (route) =>
    route.fulfill({ json: { nodeId: route.request().url().split("/").at(-2), interfaces: [] } }),
  );

  await authenticate(page);
  await page.locator("#peerSelect").selectOption({ index: 0 });
  const importPolicy = page.locator(".channel-policy-disclosure").first();
  await importPolicy.locator("summary").click();
  await importPolicy.locator("label").filter({ hasText: "自定义" }).click();
  await importPolicy.locator("label").filter({ hasText: "当前项编写" }).click();

  const source = "if net ~ [ 203.0.113.0/24 ] then accept;\nreject;";
  const editor = importPolicy.locator("textarea.policy-source-editor");
  await expect(editor).toBeVisible();
  await editor.fill(source);
  await page.getByRole("button", { name: "预检配置", exact: true }).click();
  await expect(page.locator("body")).toContainText("预检通过");

  expect(previewBody?.channels.ipv4.importPolicy).toMatchObject({
    mode: "custom",
    filterId: null,
    inlineFilterSource: source,
  });
  await expect(importPolicy.locator(".code-input-lines")).toHaveText("1\n2");
});

test("属性动作只在确认预检凭据后插入原会话草稿，编辑后重新预检", async ({ page }) => {
  const writes: Array<Record<string, unknown>> = [];
  let draft: Record<string, unknown> = {};
  let committedRevision: number | undefined;
  // The mocked write never reaches the fixture database. Its polling endpoints
  // must still report the committed revision when the preview is debounced.
  await page.route(/\/api\/nodes\/(?:[^/?]+\/runtime|health)(?:\?.*)?$/, async route => {
    if (committedRevision === undefined) return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), inventoryRevision: committedRevision } });
  });
  await page.route("**/api/functions", async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    const { inventoryRevision, previewId, candidateHash, mode, ...resource } = body;
    committedRevision = inventoryRevision + 1;
    await route.fulfill({ json: { resource, inventoryRevision: committedRevision, inventory: { functions: [resource] }, deployment: deploymentReport() } });
  });
  await page.route("**/api/sessions/preview", async route => {
    const session = route.request().postDataJSON();
    draft = session;
    await route.fulfill({ headers: reviewHeaders(route), json: {
      valid: true, inventoryRevision: session.inventoryRevision, previewId: "session-preview",
      candidateHash: "session-hash", diff: "", config: "", sessionConfig: "protocol bgp e2e_peer {}",
      session: { ...session, id: "session_e2e" }, events: [], validation: { ok: true, stdout: "", stderr: "" },
    } });
  });
  await authenticate(page);
  const form = page.locator("#sessionEditorApp");
  const address = form.locator("[data-field=localAddress] input");
  await address.fill("192.0.2.43");
  const policy = form.locator('[data-family="ipv4"] .channel-policy-disclosure').first();
  await policy.locator("summary").click();
  await policy.getByRole("button", { name: /属性动作/ }).click();
  const dialog = page.getByRole("dialog", { name: "生成策略属性动作" });
  await dialog.getByLabel("BIRD Function 名称").fill("fn_e2e_preference");
  await dialog.getByLabel("筛选表达式").fill("net ~ [ 203.0.113.0/24 ]");
  await dialog.getByLabel("Local Preference").fill("130");
  const check = dialog.getByRole("button", { name: "预检属性动作" });
  await check.click();
  const review = dialog.getByRole("region", { name: "属性动作预检" });
  await expect(review).toContainText("预检通过");
  await expect(review).toContainText("bgp_local_pref = 130");
  await dialog.getByLabel("Local Preference").press("Enter");
  await expect(dialog.getByRole("button", { name: "确认创建并加入策略" })).toBeVisible();
  expect(writes).toHaveLength(0);

  await dialog.getByLabel("Local Preference").fill("140");
  await expect(review).toHaveCount(0);
  const pending = page.waitForResponse("**/api/functions/preview");
  await check.click();
  const response = await (await pending).json();
  await expect(review).toContainText("bgp_local_pref = 140");
  await dialog.getByRole("button", { name: "确认创建并加入策略" }).click();
  await expect(dialog).toBeHidden();
  // Exercise the background refresh between accepting a Function and previewing the edited draft.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(policy.locator("summary")).toContainText("1 个 Function");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    mode: "apply", inventoryRevision: response.inventoryRevision, previewId: response.previewId,
    candidateHash: response.candidateHash, id: response.resource.id, source: response.resource.source,
  });
  await expect(address).toHaveValue("192.0.2.43");
  await expect.poll(() => draft.inventoryRevision).toBe(response.inventoryRevision + 1);
  expect(draft).toMatchObject({ channels: { ipv4: { importPolicy: { steps: [
    { type: "function", functionId: response.resource.id, action: "execute" }, { type: "form" },
  ] } } } });
});

test("切换地址族后，原通道的错误会展开并聚焦对应输入框", async ({ page }) => {
  await authenticate(page);
  const form = page.locator("#sessionEditorApp");
  const ipv4 = form.locator("#ebgp-ipv4-tab");
  const ipv6 = form.locator("#ebgp-ipv6-tab");
  await ipv4.focus();
  await ipv4.press("ArrowRight");
  await expect(ipv6).toBeFocused();
  const policy = form.locator('[data-family="ipv6"] .channel-policy-disclosure').first();
  await policy.locator("summary").click();
  await policy.locator("label").filter({ hasText: "自定义" }).click();
  await policy.locator("label").filter({ hasText: "当前项编写" }).click();
  const editor = policy.locator("textarea.policy-source-editor");
  await editor.fill("if net ~ [ 2001:db8::/32 ] then accept;");
  await policy.locator("label").filter({ hasText: "可视化" }).click();
  await policy.locator("label").filter({ hasText: "自定义" }).click();
  await expect(editor).toHaveValue("if net ~ [ 2001:db8::/32 ] then accept;");
  await editor.fill("");
  await policy.locator("summary").click();
  await ipv4.click();
  await form.getByRole("button", { name: "预检配置", exact: true }).click();
  await expect(editor).toBeFocused();
  await expect(ipv6).toHaveAttribute("aria-selected", "true");
  await expect(form.locator(".session-form-error")).toBeVisible();
});

test("创建属性动作的入口能首次打开异步资源页并定位 Function", async ({ page }) => {
  await authenticate(page);
  const policy = page.locator('#sessionEditorApp [data-family="ipv4"] .channel-policy-disclosure').first();
  await policy.locator("summary").click();
  await policy.getByRole("button", { name: "前往资源管理 Tab 管理 Function" }).click();
  await expect(page.locator('#resourceFunctionsTab')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#resource-functions h3')).toBeFocused();
});

test("移除会话时丢失回执只核对一次，刷新失败仍反映已确认的删除", async ({ page }) => {
  await authenticate(page);
  const remove = page.getByRole("button", { name: "移除当前会话", exact: true });
  await expect(remove).toBeEnabled();
  let revision: number | null = null;
  let writes = 0;
  let reads = 0;
  await page.route("**/api/dashboard**", route => route.fulfill({ status: 503, json: { error: "清单刷新失败" } }));
  await page.route("**/api/sessions/editor-context*", route => {
    if (revision === null) return route.fallback();
    reads++;
    return route.fulfill({ json: { session: null, inventoryRevision: revision + 1 } });
  });
  await page.route(/\/api\/sessions\/[^/?]+$/, route => {
    if (route.request().method() !== "DELETE") return route.fallback();
    writes++;
    revision = route.request().postDataJSON().inventoryRevision;
    return route.abort("connectionreset");
  });
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  await expect(remove).toHaveCount(0);
  await expect(page.getByTestId("session-draft-state")).toHaveText("尚未配置");
  await expect(page.locator("#toastRegion")).toContainText("会话已移除，读取最新配置失败");
  expect(revision).not.toBeNull();
  expect(writes).toBe(1);
  expect(reads).toBe(1);
});

test("缺少授权凭据的 eBGP 预检即使返回成功也不能进入确认", async ({ page }) => {
  let writes = 0;
  await page.route("**/api/sessions/preview", async route => {
    const session = route.request().postDataJSON();
    await route.fulfill({ headers: reviewHeaders(route), json: {
      valid: true, inventoryRevision: session.inventoryRevision, candidateHash: "no-ticket",
      session: { ...session, id: "incomplete" }, events: [], validation: { ok: true, stdout: "", stderr: "" },
    } });
  });
  await page.route("**/api/sessions/apply", async route => {
    writes++;
    await route.abort();
  });
  await authenticate(page);
  const apply = page.getByRole("button", { name: /^(应用会话变更|重新下发会话)$/ });
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(page.locator(".session-form-error")).toContainText("完整预检结果");
  await expect(page.getByRole("dialog", { name: "应用节点会话配置" })).toHaveCount(0);
  expect(writes).toBe(0);
});
