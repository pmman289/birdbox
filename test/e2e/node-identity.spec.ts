import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session";

const node = { id: "reset_test", name: "Credential reset", routerId: "192.0.2.100", transport: "agent" };

// A synthetic credential is valid for the lifetime of this fixture. Do not
// retain the generated script, token, or authenticated request in artifacts.
test.use({ trace: "off", screenshot: "off" });

function connect(page: Page, endpoint: "register" | "heartbeat", token: string) {
  return page.request.post("/api/agent/" + endpoint, {
    headers: { authorization: "Bearer " + token },
    data: { nodeId: node.id, ...(endpoint === "register" ? { protocolVersion: 1, agentVersion: "fixture" } : {}) },
  });
}

test("重置 Agent 凭据需要输入准确的节点 ID，保留草稿并立即撤销旧令牌", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/nodes", { data: node });
  expect(created.status()).toBe(201);
  try {
    const previous = (await created.json()).agentToken;
    expect((await connect(page, "register", previous)).status()).toBe(200);
    await page.reload();
    await page.locator("#resourceWorkspaceTab").click();
    const edit = page.getByRole("button", { name: "编辑节点 " + node.name });
    await edit.click();
    await expect(page.locator("#nodeOnboardingPanel")).toContainText("生成脚本不会中断原 Agent");
    await page.locator("#nodeEditorName").fill("未保存的名称");
    const summary = page.getByText("重置 Agent 凭据", { exact: true });
    await summary.click();
    const confirm = page.locator("#credentialResetConfirmation");
    const reset = page.locator("#resetAgentCredentialButton");
    await confirm.fill("wrong");
    await expect(reset).toBeDisabled();
    await confirm.press("Enter");
    await expect(page.locator("#nodeDialog")).toBeVisible();
    expect((await connect(page, "heartbeat", previous)).status()).toBe(200);
    await confirm.fill(node.id);
    const response = page.waitForResponse(res => res.url().endsWith("/api/nodes/setup-script") && res.request().method() === "POST");
    await reset.click();
    const result = await response;
    expect(result.status()).toBe(200);
    expect(result.headers()["cache-control"]).toContain("no-store");
    const sent = result.request().postDataJSON();
    expect(sent.rotateCredential).toBe(true);
    expect(sent.name).toBe(node.name);
    expect(Number.isSafeInteger(sent.inventoryRevision)).toBe(true);
    await expect(page.locator("#nodeSetupGuide")).toBeVisible();
    await expect(page.locator("#nodeEditorName")).toHaveValue("未保存的名称");
    const next = (await result.json()).agentToken;
    expect((await connect(page, "heartbeat", previous)).status()).toBe(401);
    expect((await connect(page, "register", next)).status()).toBe(200);
    await summary.click();
    await expect(confirm).toHaveValue("");
    await expect(reset).toBeDisabled();
    await page.locator("#nodeDialog").getByRole("button", { name: "取消", exact: true }).click();
    await edit.click();
    await expect(page.locator("#nodeSetupGuide")).toHaveCount(0);
    await expect(page.locator("#nodeEditorName")).toHaveValue(node.name);
  } finally {
    const removed = await page.request.delete("/api/nodes/" + node.id + "?force=true");
    expect(removed.status()).toBe(200);
    await page.request.post("/api/auth/logout");
  }
});

test("凭据重置遇到网关超时时只核对状态，不提供无效脚本", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/nodes", { data: node });
  expect(created.status()).toBe(201);
  try {
    await page.reload();
    await page.locator("#resourceWorkspaceTab").click();
    await page.getByRole("button", { name: "编辑节点 " + node.name }).click();
    await page.locator("#nodeEditorName").fill("凭据待核对的草稿");
    let writes = 0;
    await page.route("**/api/nodes/setup-script", async route => {
      writes++;
      const ack = await route.fetch();
      expect(ack.status()).toBe(200);
      await route.fulfill({ status: 504, json: { error: "gateway timeout" } });
    });
    await page.getByText("重置 Agent 凭据", { exact: true }).click();
    await page.locator("#credentialResetConfirmation").fill(node.id);
    const status = page.waitForResponse(res => res.url().endsWith("/api/agent/status"));
    await page.locator("#resetAgentCredentialButton").click();
    await status;
    await expect(page.locator("#nodeOnboardingPanel")).toContainText("旧凭据可能已失效");
    await expect(page.locator("#nodeSetupGuide")).toHaveCount(0);
    await expect(page.locator("#nodeEditorName")).toHaveValue("凭据待核对的草稿");
    await expect(page.getByRole("button", { name: "加载最新版本并对比" })).toBeVisible();
    expect(writes).toBe(1);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    expect((await page.request.delete("/api/nodes/" + node.id + "?force=true")).status()).toBe(200);
    await page.request.post("/api/auth/logout");
  }
});
