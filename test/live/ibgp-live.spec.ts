import type { IbgpDomainListResponse } from "../../packages/contracts/src/api.js";
import { expect, test } from "../helpers/demo-browser.js";

test.afterEach(async ({ page }) => { await page.request.post("/api/auth/logout"); });

test("iBGP real HTTP topology → independent endpoints → readonly preview → reviewed apply → edit/disable → delete", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  const read = async (): Promise<IbgpDomainListResponse> => {
    const response = await page.request.get("/api/ibgp-domains");
    expect(response.ok()).toBe(true);
    return response.json();
  };

  await page.goto("/");
  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
  await page.locator("#ibgpWorkspaceTab").click();
  await expect(page.locator("#ibgpName")).toBeVisible();
  await page.getByRole("button", { name: "新建域", exact: true }).click();
  const name = `iBGP验收_${info.project.name}_${Date.now()}`;
  await page.locator("#ibgpName").fill(name);
  await page.getByRole("button", { name: "添加连接", exact: true }).click();
  const cards = page.locator(".ibgp-canvas .ibgp-node");
  await cards.filter({ hasText: "Core Router A" }).click();
  await expect(page.locator(".ibgp-node-endpoint-a")).toHaveText("A");
  await cards.filter({ hasText: "Core Router B" }).click();
  await page.getByRole("button", { name: "同时查看双端", exact: true }).click();
  const editors = page.locator(".ibgp-side-editor");
  await expect(editors).toHaveCount(2);
  const left = editors.first();
  const right = editors.nth(1);
  const leftName = `live_ibgp_${info.project.name}_left`;
  const rightName = `live_ibgp_${info.project.name}_right`;
  await left.getByLabel("协议名称").fill(leftName);
  await right.getByLabel("协议名称").fill(rightName);
  await left.getByLabel("本地端口").fill("1179");
  await right.getByLabel("本地端口").fill("2179");

  const preview = page.getByRole("dialog", { name: "保存前预检", exact: true });
  const save = page.getByRole("button", { name: /^保存域/ }).last();
  const reviewAndApply = async (action: "确认应用 · 2 个节点" | "仅保存域信息") => {
    const before = await read();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(preview).toBeVisible();
    const confirm = preview.getByRole("button", { name: action, exact: true });
    await expect(confirm).toBeEnabled();
    if (action === "仅保存域信息") {
      await expect(preview).toContainText("不会向节点下发");
      await expect(preview).toContainText("受影响节点 0");
    }
    expect((await read()).inventory).toEqual(before.inventory);
    await confirm.click();
    await expect(preview).not.toBeVisible();
    await expect(save).toBeVisible();
  };
  await reviewAndApply("确认应用 · 2 个节点");
  const stored = await read();
  const domain = stored.domains.find(item => item.name === name);
  if (!domain) throw new Error("iBGP 域未保存");
  const sessions = (snapshot: IbgpDomainListResponse) =>
    snapshot.inventory.sessions.filter(item => item.managedBy?.domainId === domain.id);
  expect(sessions(stored).map(item => [item.nodeId, item.protocolName, item.localPort])).toEqual([
    ["core_a", leftName, 1179], ["core_b", rightName, 2179],
  ]);
  await expect(left.getByLabel("协议名称")).toHaveValue(leftName);
  await page.locator("label.compact-toggle").filter({ hasText: "启用当前连接" }).click();
  await reviewAndApply("确认应用 · 2 个节点");
  expect(sessions(await read()).map(item => item.enabled)).toEqual([false, false]);

  await page.getByRole("button", { name: "移除连接", exact: true }).click();
  await page.getByRole("button", { name: "从域移除 Core Router A" }).click();
  await expect(page.getByRole("button", { name: "恢复成员 Core Router A" })).toBeVisible();
  await reviewAndApply("仅保存域信息");
  const isolated = await read();
  expect(isolated.inventory.ibgpDomains.find(item => item.id === domain.id)?.members.map(member => member.nodeId)).toEqual(["core_b"]);
  expect(sessions(isolated)).toEqual([]);
  await expect(cards.filter({ hasText: "Core Router A" })).toContainText("未加入");
  await expect(page.getByRole("button", { name: "从域移除 Core Router B" })).toBeVisible();

  await Promise.all([
    page.waitForResponse(response => response.request().method() === "DELETE"
      && response.url().endsWith(`/api/ibgp-domains/${domain.id}`) && response.ok()),
    page.locator(".ibgp-toolbar").getByRole("button", { name: "删除", exact: true }).click(),
  ]);
  const removed = await read();
  expect(removed.domains.some(item => item.id === domain.id)).toBe(false);
  expect(sessions(removed)).toEqual([]);
  expect(errors).toEqual([]);
});
