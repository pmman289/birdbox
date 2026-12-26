import { expect, test, type Page } from "@playwright/test";
import type { DashboardResponse, DeploymentReport } from "../../packages/contracts/src/api";
import type { ManagedNode } from "../../packages/contracts/src/inventory";
import { signIn } from "./session";

test.use({ trace: "off", screenshot: "off" });
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

const initialRevision = 23;
const target = { id: "edge", name: "E2E Edge" };
const deployment = (applied: boolean): DeploymentReport => ({
  applied, nodeIds: [target.id], nodes: [target], sessions: [],
});

/** Exercise reads and writes against the same synthetic inventory. No node
 * management request in this suite reaches the fixture's SSH transport. */
async function openSsh(page: Page, legacy = false) {
  let original: DashboardResponse;
  let before: ManagedNode;
  let after: ManagedNode;
  const state = {
    reads: 0,
    unavailable: false,
    get agent() { return after; },
    save(node?: ManagedNode) {
      original.inventory.nodes = original.inventory.nodes.filter(item => item.id !== target.id);
      if (node) original.inventory.nodes.push(node);
      return { inventory: original.inventory, inventoryRevision: original.inventoryRevision = initialRevision + 1, events: [] };
    },
  };
  await page.route("**/api/dashboard**", async route => {
    if (original) {
      state.reads++;
      if (state.unavailable) return route.fulfill({ status: 503, json: { error: "temporary failure" } });
      return route.fulfill({ json: original });
    }
    const response = await route.fetch();
    original = await response.json();
    original.inventoryRevision = initialRevision;
    before = original.inventory.nodes.find(node => node.id === target.id)!;
    Object.assign(before, {
      deploymentMode: legacy ? "legacy" : "include", sshIdentity: legacy ? "default" : "managed",
      mainConfigPath: "/etc/bird/bird.conf", socketPath: "/run/test.ctl",
      generatedConfigPath: legacy ? "/runtime/bird.conf" : "/managed/generated.conf",
    });
    after = {
      ...before, transport: "agent", deploymentMode: "include", sshUser: null, sshHost: null, sshPort: null,
      sshIdentity: "default",
      mainConfigPath: legacy ? "/runtime/bird.conf" : before.mainConfigPath,
      generatedConfigPath: legacy ? "/runtime/bird.conf.agent.conf" : before.generatedConfigPath,
    };
    return route.fulfill({ response, json: original });
  });
  await page.route("**/api/agent/status", route => route.fulfill({ json: { agents: [], versions: [] } }));
  await signIn(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
  await expect(page.locator("#nodeAgentUpgradePanel")).toBeVisible();
  state.reads = 0;
  return state;
}

test("SSH 切换回执丢失，核对旧整文件实例、同 ID 路径和新管理方式，不重复切换", async ({ page }) => {
  const state = await openSsh(page, true);
  let writes = 0;
  await page.route("**/api/nodes/edge/promote-agent", route => {
    writes++;
    return route.fulfill({ status: 504, json: { message: "gateway timeout" } });
  });
  const dialog = page.locator("#nodeDialog");
  await dialog.locator("#nodeEditorName").fill("Unsaved SSH draft");
  await dialog.getByRole("button", { name: "切换为 Agent", exact: true }).click();
  const review = dialog.getByLabel("核对 Agent 切换结果");
  await expect(review).toContainText("最新库存仍显示 SSH 管理");
  await expect(review).toContainText("E2E Edge");
  await expect(review).toContainText("/runtime/bird.conf.agent.conf");
  await expect(review).toContainText("保留 SSH 授权");
  await expect(dialog.locator("#nodeAgentUpgradePanel")).toHaveCount(0);
  await expect(dialog.locator("#nodeRetireActions")).toHaveCount(0);
  await expect(dialog.locator("#nodeSetupGuide")).toHaveCount(0);
  const check = review.getByRole("button", { name: "重新核对切换结果" });
  state.save({ ...state.agent, mainConfigPath: "/etc/bird/bird.conf" });
  await check.click();
  await expect(review).toContainText("节点类型或配置与提交内容不一致");
  const open = review.getByRole("button", { name: "查看 Agent 节点" });
  await expect(open).toHaveCount(0);
  state.save(state.agent);
  await check.click();
  await expect(review).toContainText("已在最新库存中确认");
  await open.click();
  await expect(dialog.locator("#nodeAgentSelfUpgradePanel")).toBeVisible();
  await expect(dialog.locator("#nodeEditorName")).toHaveValue(target.name);
  expect(writes).toBe(1);
  expect(state.reads).toBe(3);
});

test("切换已提交但收尾失败，读取失败时仍保留手工核对入口", async ({ page }) => {
  const state = await openSsh(page);
  let writes = 0;
  await page.route("**/api/nodes/edge/promote-agent", route => {
    writes++;
    state.save(state.agent);
    state.unavailable = true;
    return route.fulfill({ status: 503, json: {
      code: "DEPLOYMENT_CLEANUP_PENDING", error: "部署收尾待重试", deployment: deployment(true),
    } });
  });
  await page.getByRole("button", { name: "切换为 Agent", exact: true }).click();
  const review = page.getByLabel("核对 Agent 切换结果");
  await expect(review).toContainText("切换已提交");
  await expect(review).toContainText("无法读取最新库存");
  state.unavailable = false;
  await review.getByRole("button", { name: "重新核对切换结果" }).click();
  await expect(review).toContainText("已在最新库存中确认");
  await expect(review).toContainText("控制器正在重试收尾");
  await expect(page.locator("#nodeCleanupDialog")).toBeHidden();
  expect(writes).toBe(1);
  expect(state.reads).toBe(2);
});

test("切换收到完整提交回执后正常关闭并刷新一次", async ({ page }) => {
  const state = await openSsh(page);
  await page.route("**/api/nodes/edge/promote-agent", route => route.fulfill({ json: {
    ...state.save(state.agent), node: state.agent, deployment: deployment(true),
  } }));
  await page.getByRole("button", { name: "切换为 Agent", exact: true }).click();
  await expect(page.locator("#nodeDialog")).toBeHidden();
  await expect(page.locator("#toastRegion")).toContainText("节点已切换为 Agent 管理");
  expect(state.reads).toBe(1);
});

for (const force of [false, true]) {
  test(`${force ? "强制" : "正常"}删除按远端清理的实际确认结果提示`, async ({ page }) => {
    const state = await openSsh(page);
    await page.route("**/api/nodes/edge*", route => {
      expect(route.request().method()).toBe("DELETE");
      expect(new URL(route.request().url()).search).toBe(force ? "?force=true" : "");
      return route.fulfill({ json: { ...state.save(), cleanupRequired: force, deployment: deployment(!force) } });
    });
    page.on("dialog", dialog => dialog.accept(dialog.type() === "prompt" ? "强制删除 edge" : undefined));
    if (force) await page.getByText("节点无法连接时删除", { exact: true }).click();
    await page.locator(force ? "#forceDeleteNodeButton" : "#deleteNodeButton").click();
    const cleanup = page.locator("#nodeCleanupDialog");
    await expect(cleanup).toContainText(force ? "未清空节点配置" : "已确认清空受管配置");
    await expect(cleanup).toContainText("authorized_keys");
    await expect(cleanup).not.toContainText(force ? "已确认清空" : "强制删除");
    await expect.poll(() => state.reads).toBe(1);
  });
}

test("删除已提交的错误回执不能代替远端清理证明", async ({ page }) => {
  const state = await openSsh(page);
  await page.route("**/api/nodes/edge", route => {
    state.save();
    return route.fulfill({ status: 503, json: {
      code: "DEPLOYMENT_CLEANUP_PENDING", error: "已提交，收尾待重试", deployment: deployment(true),
    } });
  });
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#deleteNodeButton").click();
  const cleanup = page.locator("#nodeCleanupDialog");
  await expect(cleanup).toContainText("删除已提交，远端清理待核对");
  await expect(cleanup).toContainText("先保留服务和授权");
  await expect(cleanup).not.toContainText("已确认清空");
  await expect.poll(() => state.reads).toBe(1);
});
