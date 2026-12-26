import { expect, test, type Page } from "@playwright/test";
import type { DashboardResponse, DeploymentReport, SourcePolicyTask } from "../../packages/contracts/src/api";
import type { ManagedNode, SourcePolicyEgress } from "../../packages/contracts/src/inventory";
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
const globalPolicy: SourcePolicyEgress = {
  id: "branch", label: "Branch Exit", nodeIds: null, enabled: true, rulePriorityBase: 12048,
  copyInternalRoutes: false, internalDefineIds: [],
  groups: [{ id: "exit", egressAddress: "192.0.2.92", sources: ["198.51.100.0/24"], kernelTable: 50100, ruleSlot: 0 }],
};
const historical: SourcePolicyTask = {
  id: "task_" + "d".repeat(32), taskRevision: initialRevision, nodeId: target.id, nodeName: target.name,
  resourceId: "old", resourceLabel: "Historic Exit", management: "manual", operation: "delete",
  action: "cleanup", targetLabel: "SSH old.example:22 · 192.0.2.2", blockedReason: "原目标已改变", canConfirm: true,
  updatedAt: "2026-12-26T10:00:00.000Z",
};
interface RuleFixture {
  policies?: SourcePolicyEgress[];
  tasks?: SourcePolicyTask[];
  revision?: number;
}

/** Exercise reads and writes against the same synthetic inventory. No node
 * management request in this suite reaches the fixture's SSH transport. */
async function openSsh(page: Page, legacy = false, rules: RuleFixture = {}) {
  let original: DashboardResponse;
  let before: ManagedNode;
  let after: ManagedNode;
  const state = {
    reads: 0,
    taskReads: 0,
    tasks: rules.tasks ?? [],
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
    original.inventory.sourcePolicies = rules.policies ?? [];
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
  await page.route("**/api/source-policy-tasks", route => {
    state.taskReads++;
    return route.fulfill({ json: { inventoryRevision: rules.revision ?? original.inventoryRevision, tasks: state.tasks } });
  });
  await page.route("**/api/agent/status", route => route.fulfill({ json: { agents: [], versions: [] } }));
  await signIn(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
  await expect(page.locator("#nodeAgentUpgradePanel")).toBeVisible();
  await expect(page.locator("#nodeAgentUpgradePanel")).toContainText("当前由 SSH 管理");
  state.reads = 0;
  return state;
}

test("SSH 切换回执丢失，核对旧整文件实例、同 ID 路径和新管理方式，不重复切换", async ({ page }) => {
  const state = await openSsh(page, true);
  let writes = 0;
  await page.route("**/api/nodes/edge/promote-agent", route => {
    writes++;
    expect(route.request().postDataJSON()).toEqual({ inventoryRevision: initialRevision });
    return route.fulfill({ status: 504, json: { message: "gateway timeout" } });
  });
  const dialog = page.locator("#nodeDialog");
  await dialog.locator("#nodeEditorName").fill("Unsaved SSH draft");
  page.once("dialog", prompt => prompt.accept());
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
  page.once("dialog", prompt => prompt.accept());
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
  page.once("dialog", prompt => prompt.accept());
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

test("旧页面请求升级脚本时携带已核对的版本，冲突后不允许交接或重装", async ({ page }) => {
  await openSsh(page);
  const dialog = page.locator("#nodeDialog");
  const generate = dialog.getByRole("button", { name: "生成升级脚本", exact: true });
  await page.route("**/api/nodes/edge/agent-upgrade-script", route => {
    expect(route.request().postDataJSON()).toEqual({ inventoryRevision: initialRevision });
    return route.fulfill({ status: 409, json: { code: "STATE_CONFLICT", error: "节点已更换主机" } });
  });
  await generate.click();
  await expect(dialog.getByLabel("库存冲突对比")).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(dialog.locator("#reinstallNodeButton")).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "切换为 Agent", exact: true })).toBeDisabled();
  await expect(dialog.locator("#nodeSetupGuide")).toHaveCount(0);
});

test("切换前确认目标和路径，另一管理员变更后不将旧版本转交 Agent", async ({ page }) => {
  await openSsh(page);
  let writes = 0;
  await page.route("**/api/nodes/edge/promote-agent", route => {
    writes++;
    expect(route.request().postDataJSON()).toEqual({ inventoryRevision: initialRevision });
    return route.fulfill({ status: 409, json: { code: "STATE_CONFLICT", error: "库存已变化" } });
  });
  const dialog = page.locator("#nodeDialog");
  const change = dialog.getByRole("button", { name: "切换为 Agent", exact: true });
  let message = "";
  page.once("dialog", prompt => { message = prompt.message(); return prompt.dismiss(); });
  await change.click();
  expect(message).toContain("E2E Edge");
  expect(message).toContain("192.0.2.22");
  expect(message).toContain("/managed/generated.conf");
  expect(message).toContain("手工规则任务");
  expect(message).toContain("systemd");
  expect(message).toContain("停用旧规则服务");
  expect(writes).toBe(0);
  page.once("dialog", prompt => prompt.accept());
  await change.click();
  await expect(dialog.getByLabel("库存冲突对比")).toBeVisible();
  await expect(dialog.getByLabel("核对 Agent 切换结果")).toHaveCount(0);
  await expect(dialog.locator("#saveNodeButton")).toBeDisabled();
  expect(writes).toBe(1);
});

test("正常删除继承全节点映射的 SSH 节点后仍能核对原设备的手工清理任务", async ({ page }) => {
  const state = await openSsh(page, false, { policies: [
    globalPolicy, { ...globalPolicy, id: "other", label: "Other Exit", nodeIds: ["other"] },
  ] });
  const warning = page.getByLabel("源地址出口规则影响");
  await expect(warning).toContainText("Branch Exit（全节点）");
  await expect(warning).not.toContainText("Other Exit");
  await page.route("**/api/nodes/edge", route => {
    expect(route.request().method()).toBe("DELETE");
    expect(route.request().postDataJSON()).toEqual({ inventoryRevision: initialRevision });
    state.tasks = [{ ...historical, resourceId: globalPolicy.id, resourceLabel: globalPolicy.label,
      taskRevision: initialRevision + 1, targetLabel: "SSH 192.0.2.22:22 · 192.0.2.2",
      operation: "update", blockedReason: "原节点已移除，请在原设备上人工核对历史规则。" }];
    return route.fulfill({ json: { ...state.save(), cleanupRequired: false, deployment: deployment(true) } });
  });
  let message = "";
  page.once("dialog", prompt => { message = prompt.message(); return prompt.accept(); });
  await page.locator("#deleteNodeButton").click();
  const cleanup = page.locator("#nodeCleanupDialog");
  await expect(cleanup).toContainText("已确认清空受管配置");
  expect(message).toContain("Branch Exit");
  expect(message).toContain("不会自动清理");
  await expect(cleanup).toContainText("旧 ip rule");
  await expect(cleanup).toContainText("开机服务");
  await expect(page.locator("#toastRegion")).toContainText("节点已删除");
  expect(state.taskReads).toBe(1);
  await cleanup.getByRole("button", { name: "查看手工规则任务" }).click();
  const queue = page.getByRole("dialog", { name: "手工规则任务" });
  await expect(queue).toContainText("原节点已移除");
  await expect(queue).toContainText("192.0.2.22:22");
  expect(state.taskReads).toBe(2);
  await page.keyboard.press("Escape");
  await expect(cleanup).toBeVisible();
});

test("映射已移除时仍按节点 ID 提醒历史待办，地址编辑和查看队列保留草稿", async ({ page }) => {
  const state = await openSsh(page, false, { tasks: [
    historical, { ...historical, id: "other-task", nodeId: "other" },
  ] });
  const dialog = page.locator("#nodeDialog");
  const warning = dialog.getByLabel("源地址出口规则影响");
  await expect(warning).toContainText("节点 edge 有 1 项手工待办");
  await dialog.locator("#nodeEditorSshHost").fill("new.example");
  await dialog.locator("#nodeEditorSshPort").fill("2222");
  await expect(warning).toContainText("192.0.2.22");
  await expect(warning).toContainText("new.example:2222");
  expect(state.taskReads).toBe(1);
  await warning.getByRole("button", { name: "查看手工规则任务" }).click();
  await expect(page.getByRole("dialog", { name: "手工规则任务" })).toContainText("SSH old.example");
  await page.keyboard.press("Escape");
  await expect(dialog.locator("#nodeEditorSshHost")).toHaveValue("new.example");
  let writes = 0;
  await page.route("**/api/nodes/edge", route => { writes++; return route.abort(); });
  let message = "";
  page.once("dialog", prompt => { message = prompt.message(); return prompt.dismiss(); });
  await dialog.locator("#saveNodeButton").click();
  expect(message).toContain("勿在新设备上执行旧计划");
  expect(state.taskReads).toBe(2);
  expect(writes).toBe(0);
});

test("同一 SSH 端点的其他节点待办由切换冲突引导核对，不冒充当前节点的待办", async ({ page }) => {
  const state = await openSsh(page, false, { tasks: [{ ...historical, nodeId: "previous",
    targetLabel: "SSH 192.0.2.22:22 · 192.0.2.9" }] });
  const dialog = page.locator("#nodeDialog");
  const change = dialog.getByRole("button", { name: "切换为 Agent", exact: true });
  await expect(change).toBeEnabled();
  await expect(dialog.getByLabel("源地址出口规则影响")).toHaveCount(0);
  await page.route("**/api/nodes/edge/promote-agent", route => {
    expect(route.request().postDataJSON()).toEqual({ inventoryRevision: initialRevision });
    return route.fulfill({ status: 409, json: { code: "SOURCE_POLICY_TASK_PENDING", error: "原设备仍有手工任务" } });
  });
  page.once("dialog", prompt => prompt.accept());
  await change.click();
  const warning = dialog.getByLabel("源地址出口规则影响");
  await expect(warning).toContainText("同一 SSH 端点");
  await expect(warning).toContainText("其他节点 ID");
  await expect(warning).not.toContainText("节点 edge 有");
  await warning.getByRole("button", { name: "查看手工规则任务" }).click();
  await expect(page.getByRole("dialog", { name: "手工规则任务" })).toContainText("节点 previous");
  expect(state.taskReads).toBe(2);
});

test("待办版本落后时保留指定映射的 IGP 影响提示，不把旧列表计入当前版本", async ({ page }) => {
  const state = await openSsh(page, false, {
    policies: [{ ...globalPolicy, nodeIds: ["edge"] }],
    tasks: [{ ...historical, taskRevision: initialRevision - 1 }], revision: initialRevision - 1,
  });
  const warning = page.getByLabel("源地址出口规则影响");
  await expect(warning).toContainText("暂时无法核实");
  await expect(warning).not.toContainText("节点 edge 有");
  await expect(warning).toContainText("Branch Exit（指定节点）");
  await page.locator("#nodeEditorIgpAddress").fill("192.0.2.92");
  await expect(warning).toContainText("1 个映射的本机出口会变化");
  expect(state.taskReads).toBe(1);
});

test("共享 SSH 实例阻止切换时引导核对所有实例和旧服务", async ({ page }) => {
  await openSsh(page, false, { policies: [globalPolicy] });
  await page.route("**/api/nodes/edge/promote-agent", route => route.fulfill({ status: 409,
    json: { code: "SOURCE_POLICY_TARGET_BLOCKED", error: "同一 SSH 主机有多个受管实例" } }));
  page.once("dialog", prompt => prompt.accept());
  await page.getByRole("button", { name: "切换为 Agent", exact: true }).click();
  const warning = page.getByLabel("源地址出口规则影响");
  await expect(warning).toContainText("多个 BIRD 实例");
  await expect(warning).toContainText("勿直接卸载共享服务");
  await expect(warning.getByRole("button", { name: "查看手工规则任务" })).toBeVisible();
});

test("SSH 换机没有手工任务也要确认新旧地址，取消后不下发", async ({ page }) => {
  await openSsh(page);
  const dialog = page.locator("#nodeDialog");
  await dialog.locator("#nodeEditorSshHost").fill("second.example");
  let writes = 0;
  await page.route("**/api/nodes/edge", route => { writes++; return route.abort(); });
  let message = "";
  page.once("dialog", prompt => { message = prompt.message(); return prompt.dismiss(); });
  await dialog.locator("#saveNodeButton").click();
  expect(message).toContain("192.0.2.22:22");
  expect(message).toContain("second.example:22");
  expect(message).toContain("重新下发");
  expect(writes).toBe(0);
  await expect(dialog).toBeVisible();
});
