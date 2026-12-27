import { expect, test } from "../helpers/demo-browser.js";
import type { SourcePolicyTaskDetail, SourcePolicyTaskList } from "../../packages/contracts/src/api.js";

test.use({ manualRouter: true });

test("manual rule recovery survives a lost DELETE response, an empty inventory and a new login", async ({ page }) => {
  const label = "出口变更及恢复";
  const taskPath = "/api/source-policy-tasks";
  const scripts = /#!\/bin\/sh|systemd 卸载|复制清理脚本/;
  const readTasks = async (): Promise<SourcePolicyTaskList> => {
    const response = await page.request.get(taskPath);
    expect(response.status()).toBe(200);
    return response.json();
  };
  const signIn = async () => {
    await page.goto("/");
    await page.locator("#authPassword").fill("demo-admin-password");
    await page.locator("#authSubmitButton").click();
    await expect(page.locator("#appMain")).toBeVisible();
    await page.locator("#resourceWorkspaceTab").click();
    await page.locator("#resourceSourcePoliciesTab").click();
  };
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await signIn();
  const initial = await readTasks();
  expect(initial.tasks).toEqual([]);
  await page.getByRole("button", { name: "+ 新增映射集" }).click();
  const dialog = page.locator("#sourcePolicyDialog");
  await dialog.locator("#sourcePolicyLabel").fill(label);
  await dialog.locator("#sourcePolicyGroup0").fill("192.0.2.254");
  await dialog.locator("#sourcePolicySource0_0").fill("198.51.100.0/24");
  await dialog.locator('label[for="sourcePolicyCopyInternal"]').click();
  const inspect = async (prefix: string) => {
    await dialog.getByRole("button", { name: "预检并查看变更" }).click();
    await expect(dialog.locator("#sourcePolicyPreflight")).toContainText("预检通过");
    await expect(dialog.locator("#sourcePolicyPreflight")).toContainText(prefix);
    await expect(dialog).not.toContainText(scripts);
  };
  const apply = async () => {
    await dialog.getByRole("button", { name: "确认应用", exact: true }).click();
    await expect(dialog.locator(".source-policy-heading-status")).toContainText("已保存配置");
    await expect(page.locator("#mutationWaitDialog")).toBeHidden();
    await expect(dialog).toContainText("1 项待手工处理");
    await expect(dialog).not.toContainText(scripts);
  };
  await inspect("198.51.100.0/24");
  expect(await readTasks()).toEqual(initial);
  await apply();
  const created = await readTasks();
  expect(created.tasks).toHaveLength(1);
  const first = created.tasks[0]!;
  expect(first).toMatchObject({ management: "local", nodeId: "manual_router", operation: "create", action: "apply" });
  await dialog.locator("#sourcePolicySource0_0").fill("203.0.113.0/24");
  await inspect("203.0.113.0/24");
  await expect(dialog.locator("#sourcePolicyPreflight")).toContainText("198.51.100.0/24");
  await apply();
  const updated = await readTasks();
  expect(updated.tasks).toHaveLength(1);
  expect(updated.tasks[0]!.taskRevision).toBeGreaterThan(first.taskRevision);
  const stale = await page.request.post(taskPath + "/" + first.id + "/confirm", {
    data: { inventoryRevision: updated.inventoryRevision, taskRevision: first.taskRevision },
  });
  expect(stale.status()).toBe(409);
  expect(await readTasks()).toEqual(updated);

  let deletes = 0;
  await page.route("**/api/source-policies/" + first.resourceId, async route => {
    expect(route.request().method()).toBe("DELETE");
    deletes++;
    // Transfer the real request exactly once, then drop the returned bytes.
    const response = await route.fetch({ maxRetries: 0 });
    expect(response.status()).toBe(200);
    await route.abort("connectionreset");
  });
  await dialog.getByRole("button", { name: "删除映射集" }).click();
  await expect(dialog.getByRole("button", { name: "加载最新版本并对比" })).toBeVisible();
  expect(deletes).toBe(1);
  await expect(dialog).not.toContainText(scripts);
  const removed = await readTasks();
  expect(removed.tasks).toHaveLength(1);
  expect(removed.tasks[0]).toMatchObject({ resourceId: first.resourceId, operation: "delete", action: "cleanup" });
  expect((await (await page.request.get("/api/dashboard")).json()).inventory.sourcePolicies).toEqual([]);
  await page.request.post("/api/auth/logout");
  await signIn();
  await page.getByRole("button", { name: "手工规则任务", exact: true }).click();
  const tasks = page.locator("dialog.source-task-dialog");
  await expect(tasks).toContainText(label);
  await expect(tasks).not.toContainText(scripts);
  await tasks.getByRole("button", { name: "核对最新任务" }).click();
  const detail = tasks.getByLabel("手工任务核对结果");
  await expect(detail.getByRole("button", { name: "复制清理脚本" })).toBeVisible();
  await expect(detail).toContainText("198.51.100.0/24");
  await expect(detail).toContainText("203.0.113.0/24");
  const result: SourcePolicyTaskDetail = await (await page.request.get(taskPath + "/" + removed.tasks[0]!.id)).json();
  expect(result.plan?.applyScript).toBeNull();
  expect(result.plan?.removeManagedRules.map(rule => rule.source)).toEqual(
    expect.arrayContaining(["198.51.100.0/24", "203.0.113.0/24"]),
  );
  // Acknowledge only the in-memory exercise. No script is invoked.
  await tasks.getByRole("button", { name: "确认已手工完成" }).click();
  await expect(tasks).toContainText("当前没有待处理的手工任务");
  expect(await readTasks()).toEqual({ inventoryRevision: removed.inventoryRevision, tasks: [] });
  expect(errors).toEqual([]);
});
