import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session";

const now = "2026-12-26T11:00:00Z";
const targetVersion = "0.39.0-alpha.1";
const previous = "0.38.0-alpha.17";
const nodes = Array.from({ length: 15 }, (_, i) => ({
  id: "lab_" + i, name: i === 8 ? "MiniRouter" : "Edge Router " + (i + 1),
  transport: "agent", routerId: "192.0.2." + (100 + i), listenPort: 179,
}));
const job = {
  id: "batch_regression", status: "completed", targetVersion, createdAt: now, startedAt: now,
  finishedAt: now, currentNodeId: null,
  items: nodes.map(({ id: nodeId }, index) => ({
    nodeId, targetVersion, finishedAt: now, verifyUntil: null,
    ...(index === 8 ? {
      status: "failed", startedAt: now, runningVersion: previous,
      error: `文件已替换，重新注册的版本为 ${previous}，目标版本为 ${targetVersion}`,
      result: { nodeId, taskId: "replacement", ok: true, stdout: "", stderr: "", targetVersion, stage: "replaced" },
    } : {
      status: "skipped", startedAt: null, runningVersion: null,
      error: index < 8 ? `已是最新版本 ${targetVersion}` : "前一节点升级结果待核对，后续节点未启动",
    }),
  })),
};

async function openNodes(page: Page) {
  await page.route("**/api/dashboard**", async route => {
    const data = await (await route.fetch()).json();
    data.inventory.nodes.push(...nodes);
    delete data.healthScope;
    data.health.nodeStatuses = nodes.slice(0, -1).map(({ id }, index) => ({
      nodeId: id, reachable: index !== 12, bird2: index !== 4, status: index === 12 || index === 4 ? "error" : "ready",
    }));
    await route.fulfill({ json: data });
  });
  await signIn(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourceTypeFilter").waitFor({ state: "attached" });
  const toggle = page.locator(".resource-filter-toggle");
  if (await toggle.isVisible()) await toggle.click();
  await page.locator("#resourceTypeFilter").selectOption("agent");
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

test("资源状态快捷筛选与目录选择独立，减少动效时不会播放过渡", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openNodes(page);
  const online = page.getByRole("button", { name: /筛选在线资源/ });
  await online.click();
  const unavailable = page.locator('#managementNodeRows [data-resource-id="lab_4"]');
  await expect(unavailable.locator(".resource-state")).toHaveText("在线");
  await expect(unavailable.getByText("BIRD 不可用")).toBeVisible();
  const offline = page.getByRole("button", { name: /筛选离线资源/ });
  await offline.click();
  await expect(unavailable).toHaveCount(0);
  await expect(page.locator("#resourceStatusFilter")).toHaveValue("offline");
  await expect(page.locator("#managementNodeRows > tr")).toHaveCount(1);
  await page.locator("#managementNodeRows input").check();
  await offline.click();
  await expect(page.locator("#resourceStatusFilter")).toHaveValue("");
  await expect(page.locator("#managementNodeRows > tr")).toHaveCount(nodes.length);
  await expect(page.locator("#managementNodeRows input:checked")).toHaveCount(1);
  await page.locator("#resourceStaticsTab").click();
  await page.locator("#resourceNodesTab").click();
  await expect(page.locator("#resourceTypeFilter")).toHaveValue("agent");
  expect(await page.locator("#resourceWorkspace").evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0);
});

test("批量升级置顶版本不符的节点，单独复核运行版本保留历史结果且不再下发", async ({ page }, info) => {
  if (info.project.name === "mobile") await page.emulateMedia({ colorScheme: "dark" });
  let reads = 0;
  let writes = 0;
  await page.route("**/api/agent/status", route => {
    reads++;
    const agents = nodes.map(({ id }, index) => ({
      nodeId: id, connected: true, agentVersion: index === 8 && reads === 1 ? previous : targetVersion,
    }));
    if (reads === 3) agents.push(agents[0]!); // A malformed later read must clear the old observation.
    if (reads === 4) return route.fulfill({ status: 503, json: { error: "暂时无法读取" } });
    return route.fulfill({ json: { agents, targetVersion } });
  });
  await page.route("**/api/agent/upgrades/batch", route => {
    if (route.request().method() === "POST") writes++;
    return route.fulfill({ json: { job } });
  });
  await openNodes(page);
  await page.getByRole("button", { name: /选择全部筛选结果/ }).click();
  await page.getByRole("button", { name: "批量升级 Agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  const first = dialog.locator(".batch-row").first();
  await expect(first).toContainText("MiniRouter");
  await expect(first).toContainText(previous);
  await expect(first).toContainText("失败");
  await expect(first).toContainText("检查 Agent 服务");
  await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "15");
  await dialog.screenshot({ path: info.outputPath("batch-upgrade.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: /跳过 14/ }).click();
  await expect(dialog.locator(".batch-row")).toHaveCount(14);
  await expect(dialog).toContainText("后续节点未启动");
  await dialog.getByRole("button", { name: /失败 1/ }).click();
  await expect(dialog.locator(".batch-row")).toHaveCount(1);
  if (info.project.name === "mobile") {
    await page.setViewportSize({ width: 320, height: 690 });
    await expect(dialog.locator(".batch-count")).toBeHidden();
  }
  const scope = dialog.locator(".form-caption");
  await expect(scope).toContainText("“再次批量升级”会提交全部 15 台");
  await expect(scope).toBeInViewport({ ratio: 1 });
  const verify = dialog.getByRole("button", { name: "核对运行版本" });
  await verify.click();
  await expect(dialog).toContainText("异常节点中 1 / 1 台已匹配目标");
  await expect(dialog.locator(".batch-title h3")).toHaveText("当前全部在线且匹配目标");
  await expect(dialog.getByRole("button", { name: "再次批量升级 · 全部 15 台" })).toBeVisible();
  await expect(first).toContainText("匹配目标");
  await expect(first).toContainText("当时失败");
  await expect(first).not.toContainText("检查 Agent 服务");
  await verify.click();
  await expect(dialog.getByRole("alert")).toContainText("无法核实运行版本");
  await expect(first).not.toContainText("匹配目标");
  await expect(first).toContainText(previous);
  await dialog.getByRole("button", { name: "再次批量升级" }).click();
  await expect(dialog.getByRole("alert")).toContainText("未重新提交");
  const confirmation = page.waitForEvent("dialog");
  const retry = dialog.getByRole("button", { name: "再次批量升级" }).click();
  const prompt = await confirmation;
  await prompt.dismiss();
  await retry;
  expect(prompt.message()).toContain("全部 15 个节点");
  expect(writes).toBe(0);
});

test("等待注册时显示正在处理的节点，横屏下筛选与批次结束会回到列表顶部", async ({ page }, info) => {
  await page.setViewportSize({ width: 844, height: 390 });
  let complete = false;
  const verifying = {
    ...job, status: "running", currentNodeId: "lab_8", finishedAt: null,
    items: job.items.map((item, index) => {
      if (index < 8) return item;
      const common = { ...item, error: null, runningVersion: null, finishedAt: null };
      return index === 8 ? { ...common, status: "verifying", verifyUntil: "2026-12-26T11:01:30Z" }
        : { ...common, status: "pending" };
    }),
  };
  await page.route("**/api/agent/status", route => route.fulfill({ json: { agents: [], targetVersion } }));
  await page.route("**/api/agent/upgrades/batch", route => route.fulfill({ json: { job: complete ? job : verifying } }));
  await openNodes(page);
  await page.getByRole("button", { name: /选择全部筛选结果/ }).click();
  await page.getByRole("button", { name: "批量升级 Agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  await expect(dialog.locator(".batch-title h3")).toContainText("MiniRouter · 文件已替换，等待重新注册");
  await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "8");
  const body = dialog.locator(".batch-content");
  const scrollDown = () => body.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  expect(await scrollDown()).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: /剩余 7/ }).click();
  await expect(dialog.locator(".batch-row")).toHaveCount(7);
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(0);
  await expect(dialog.locator(".batch-row").first()).toContainText("等待注册");
  expect(await scrollDown()).toBeGreaterThan(0);
  complete = true;
  await expect(dialog.getByRole("button", { name: "全部 15", exact: true })).toHaveAttribute("aria-pressed", "true", { timeout: 8000 });
  await expect(dialog.locator(".batch-row")).toHaveCount(15);
  await expect(dialog.locator(".batch-row").first()).toContainText("失败");
  await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "15");
  await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(0);
  await expect(dialog.locator(".batch-row > strong").first()).toBeInViewport({ ratio: 1 });
  await dialog.screenshot({ path: info.outputPath("batch-landscape.png"), animations: "disabled" });
});

test("历史批次与当前主控目标独立，重新提交前须确认最新目标和整批数量", async ({ page }, info) => {
  const current = "0.39.0-alpha.3";
  const next = "0.39.0-alpha.4";
  let reads = 0;
  let writes = 0;
  await page.route("**/api/agent/status", route => {
    reads++;
    const agents = nodes.map(({ id }, index) => ({
      nodeId: id, connected: true, agentVersion: index === 8 ? current : targetVersion,
    }));
    return route.fulfill({ json: { agents, targetVersion: reads >= 3 ? next : current } });
  });
  await page.route("**/api/agent/upgrades/batch", route => {
    if (route.request().method() === "POST") writes++;
    return route.fulfill({ json: { job } });
  });
  await openNodes(page);
  await page.getByRole("button", { name: /选择全部筛选结果/ }).click();
  await page.getByRole("button", { name: "批量升级 Agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  await expect(dialog).toContainText("批次目标 " + targetVersion);
  await expect(dialog).toContainText("当前主控目标 " + current);
  await expect(dialog).not.toContainText("检查 Agent 服务");
  await dialog.getByRole("button", { name: "核对运行版本" }).click();
  const first = dialog.locator(".batch-row").first();
  await expect(first.locator(".batch-observation.match")).toContainText(current + " · 匹配当前主控目标");
  await expect(first).not.toContainText("检查 Agent 服务");
  await expect(first).toContainText("失败");
  await expect(dialog).toContainText("异常节点中 1 / 1 台已匹配当前主控目标");
  await expect(dialog).toContainText("仅匹配批次目标");
  await dialog.screenshot({ path: info.outputPath("batch-current-target.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: /失败 1/ }).click();
  const confirmation = page.waitForEvent("dialog");
  const retry = dialog.getByRole("button", { name: "再次批量升级" }).click();
  const prompt = await confirmation;
  await prompt.dismiss();
  await retry;
  expect(prompt.message()).toContain("原批次目标 " + targetVersion);
  expect(prompt.message()).toContain("当前主控目标 " + next);
  expect(prompt.message()).toContain("全部 15 个节点");
  expect(writes).toBe(0);
});

test("升级复核只提交未启动的六台，保留 MiniRouter 的历史并核对全部 15 台", async ({ page }, info) => {
  const writes: unknown[] = [];
  const remaining = nodes.slice(9);
  const continued = {
    ...job, id: "continued_6",
    items: remaining.map(({ id: nodeId }) => ({
      nodeId, status: "success", targetVersion, runningVersion: targetVersion, error: null, verifyUntil: null,
      startedAt: now, finishedAt: now, result: {
        nodeId, ok: true, taskId: "task_" + nodeId, targetVersion, stage: "replaced", stdout: "", stderr: "",
      },
    })),
  };
  await page.route("**/api/agent/status", route => route.fulfill({ json: {
    targetVersion, agents: nodes.map(({ id: nodeId }, index) => ({
      nodeId, connected: true, agentVersion: index < 9 || writes.length ? targetVersion : previous,
    })),
  } }));
  await page.route("**/api/agent/upgrades/batch", route => {
    if (route.request().method() === "POST") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: writes.length ? { job: continued, history: [job] } : { job } });
  });
  await openNodes(page);
  await page.getByRole("button", { name: /选择全部筛选结果/ }).click();
  const open = page.getByRole("button", { name: "批量升级 Agent", exact: true });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  await expect(dialog.getByRole("button", { name: "已是目标版本 8" })).toBeVisible();
  await dialog.getByRole("button", { name: "未启动 6", exact: true }).click();
  await expect(dialog.locator(".batch-row")).toHaveCount(6);
  await dialog.getByRole("button", { name: "核对运行版本" }).click();
  await expect(dialog).toContainText("在线且匹配 9 / 15");
  await dialog.screenshot({ path: info.outputPath("batch-verified.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "继续未启动的 6 台" }).click();
  const list = dialog.getByRole("group", { name: "继续升级的节点" });
  await expect(list.getByRole("checkbox", { checked: true })).toHaveCount(6);
  await expect(list).not.toContainText("MiniRouter");
  await list.getByRole("checkbox").first().uncheck();
  await expect(dialog.getByRole("button", { name: "确认升级 5 台" })).toBeVisible();
  await list.getByRole("checkbox").first().check();
  expect(writes).toHaveLength(0);
  await dialog.getByRole("button", { name: "确认升级 6 台" }).click();
  await expect(dialog).toContainText("成功 6");
  expect(writes).toEqual([{ expectedTarget: targetVersion, nodes: remaining.map(({ id: nodeId }) =>
    ({ nodeId, expectedVersion: previous })) }]);
  await dialog.getByRole("combobox", { name: "批次记录" }).selectOption(job.id);
  await expect(dialog).toContainText("在线且匹配 15 / 15");
  await expect(dialog.locator(".batch-row").first()).toContainText("失败");
  await expect(dialog.getByRole("button", { name: "选择仍未达标节点" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await open.click();
  await expect(dialog).toContainText(job.id);
  expect(writes).toHaveLength(1);
});

test("升级名单在确认前重新核对，离线、版本未知与恢复的节点均不派发", async ({ page }) => {
  let recovered = false;
  let writes = 0;
  // The controller previously skipped lab_7 without a reported version.
  // It has since recovered, whereas lab_13 is now missing its version.
  const mixed = { ...job, items: job.items.map((item, index) => index === 7
    ? { ...item, skipKind: "version_unknown", error: "运行版本未知，请核对 Agent 注册信息" } : item) };
  await page.route("**/api/agent/status", route => route.fulfill({ json: {
    targetVersion, agents: nodes.map(({ id: nodeId }, i) => ({
      nodeId, connected: i !== 14, agentVersion: i < 9 || recovered ? targetVersion : i === 13 ? "unknown" : previous,
    })),
  } }));
  await page.route("**/api/agent/upgrades/batch", route => {
    if (route.request().method() === "POST") writes++;
    return route.fulfill({ json: { job: mixed } });
  });
  await openNodes(page);
  await page.getByRole("button", { name: /选择全部筛选结果/ }).click();
  await page.getByRole("button", { name: "批量升级 Agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "批量升级 Agent" });
  const unknown = dialog.getByRole("button", { name: "版本未知 1", exact: true });
  await unknown.click();
  await expect(dialog.locator(".batch-row")).toHaveCount(1);
  await expect(dialog.locator(".batch-row")).toContainText("Edge Router 8");
  await unknown.click();
  await dialog.getByRole("button", { name: "核对运行版本" }).click();
  await expect(dialog).toContainText("待核实 2");
  await expect(dialog.locator('[data-node-id="lab_13"]')).toContainText("当前在线，运行版本未知");
  await expect(dialog.getByRole("button", { name: "继续未启动的 4 台" })).toBeVisible();
  await dialog.getByRole("button", { name: "选择仍未达标节点" }).click();
  await expect(dialog.getByRole("checkbox")).toHaveCount(4);
  await expect(dialog).not.toContainText("Edge Router 14");
  recovered = true;
  await dialog.getByRole("button", { name: "确认升级 4 台" }).click();
  await expect(dialog.getByRole("alert")).toContainText("未提交");
  await expect(dialog).toContainText("在线且匹配 14 / 15");
  expect(writes).toBe(0);
});
