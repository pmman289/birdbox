import { reviewHeaders } from "./review-fixtures";
import { expect, test, type Page } from "@playwright/test";
import type {
  SourcePolicyManualPlan, SourcePolicyRuleInstruction, SourcePolicyTask,
} from "../../packages/contracts/src/api";
import type { SourcePolicyEgress } from "../../packages/contracts/src/inventory";

const taskId = "task_" + "a".repeat(32);
const resource: SourcePolicyEgress = {
  id: "office", label: "Branch exit", nodeIds: ["local"], enabled: true,
  copyInternalRoutes: false, internalDefineIds: [], rulePriorityBase: 12048,
  groups: [{ id: "exit", egressAddress: "192.0.2.1", sources: ["198.51.100.0/24"], kernelTable: 50100, ruleSlot: 0 }],
};
const rule: SourcePolicyRuleInstruction = {
  kind: "source", source: "198.51.100.0/24", destination: null, table: 50100,
  groupId: "exit", egressAddress: "192.0.2.1", priority: 12048,
};

async function login(page: Page) {
  await page.goto("/");
  await expect(page.locator("#authTitle")).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.locator("#authPassword").fill("playwright-admin-password");
  if (await page.locator("#authTitle").textContent() === "设置管理密码") {
    await page.locator("#authConfirmation").fill("playwright-admin-password");
  }
  await page.locator("#authSubmitButton").click();
  await sourceTab(page);
}

async function sourceTab(page: Page) {
  await expect(page.locator("#appMain")).toBeVisible();
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourceSourcePoliciesTab").click();
}

async function fixture(page: Page, legacy = false) {
  const management = legacy ? "manual" : "local";
  const scopeNodes = [
    { id: "local", name: "Branch router", transport: legacy ? "ssh" : "local" },
    { id: "edge", name: "Other router", transport: "agent" },
  ];
  const deployment = { applied: true, nodeIds: ["local"], nodes: [scopeNodes[0]], sessions: [] };
  const state = {
    revision: 12, saved: structuredClone(resource) as SourcePolicyEgress | null,
    task: null as SourcePolicyTask | null, writes: [] as string[], confirmations: [] as unknown[],
    copy: [] as string[], errors: [] as string[], reads: 0, loseReceipt: false, conflict: false,
    faultyDetail: null as Partial<SourcePolicyManualPlan> | null, staleOnRead: false, misdirect: false,
    invalidReceipt: false, mismatchPreview: false, rejectCopy: false,
  };
  const newTask = (operation: "delete" | "update"): SourcePolicyTask => ({
    id: taskId, taskRevision: state.revision, resourceId: resource.id, resourceLabel: resource.label,
    targetLabel: legacy ? "SSH old.example:22 · 192.0.2.2" : "本机 Local · 192.0.2.1 · /etc/bird/bird.conf",
    nodeId: "local", nodeName: "Branch router", management, operation, action: "cleanup", canConfirm: true, blockedReason: null,
    updatedAt: "2026-12-26T10:00:00.000Z",
  });
  const plan = (operation: SourcePolicyManualPlan["operation"], marker: string): SourcePolicyManualPlan => {
    const applying = operation === "reconcile";
    return {
      resourceId: resource.id, resourceLabel: resource.label, nodeId: "local", nodeName: "Branch router",
      operation, management, platform: "linux", birdConfig: "protocol static fixture {}",
      rules: applying ? [rule] : [], removeRules: [rule], gatewayRules: [], removeGatewayRules: [],
      managedRules: applying ? [rule] : [], removeManagedRules: [rule], instructions: [], warning: null,
      applyScript: applying ? marker + "_APPLY" : null, cleanupScript: marker + "_CLEANUP",
      systemdUnit: null, systemdInstallScript: marker + "_PERSIST", upgradeRequired: legacy,
    };
  };
  page.on("pageerror", error => state.errors.push(error.message));
  await page.exposeFunction("captureSourceText", (text: string) => state.copy.push(text));
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: (window as unknown as { captureSourceText(text: string): Promise<void> }).captureSourceText },
  }));
  await page.route("**/api/dashboard**", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.inventoryRevision = state.revision;
    data.inventory.sourcePolicies = state.saved ? [state.saved] : [];
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/source-policies/editor-context*", route => route.fulfill({ json: {
    scopeNodes, resource: state.saved, inventoryRevision: state.revision,
  } }));
  await page.route("**/api/source-policies/preview", route => {
    const payload = route.request().postDataJSON();
    const preview = plan("update", "PREVIEW_FORBIDDEN");
    if (state.mismatchPreview && payload.mode !== "plan") preview.nodeId = "edge";
    return route.fulfill({ headers: reviewHeaders(route), json: {
      inventoryRevision: state.revision, resource: { ...resource, enabled: payload.enabled, nodeIds: payload.nodeIds },
      manualPlans: [preview], ruleChanges: [{
        resourceId: resource.id, nodeId: "local", nodeName: "Branch router", management,
        addRules: [], removeRules: [rule],
      }],
      ...(payload.mode === "plan" ? {} : {
        valid: true, previewId: "ticket", candidateHash: "review",
        configs: [{ nodeId: "local", config: "fixture", diff: "- old", validation: { ok: true, stderr: "", stdout: "" } }],
      }),
    } });
  });
  await page.route("**/api/source-policies/office/plan?*", route => route.fulfill({ json: {
    inventoryRevision: state.revision, plan: plan("reconcile", state.rejectCopy ? "REPLACED" : "VERIFIED"),
  } }));
  await page.route("**/api/source-policies/office", route => {
    const method = route.request().method();
    const operation = method === "DELETE" ? "delete" : "update";
    state.writes.push(method);
    state.saved = method === "DELETE" ? null : { ...resource, enabled: false };
    state.revision++;
    state.task = newTask(operation);
    if (state.loseReceipt) return route.abort("connectionreset");
    const result = plan(operation, "RECEIPT_FORBIDDEN");
    if (state.misdirect) result.nodeId = "edge";
    return route.fulfill({ json: {
      deployment, manualPlans: [result], manualTasks: [state.task], inventoryRevision: state.revision,
      resource: state.saved, inventory: { sourcePolicies: state.saved ? [state.saved] : [] },
    } });
  });
  await page.route("**/api/source-policy-tasks", route => route.fulfill({ json: {
    inventoryRevision: state.revision, tasks: state.task ? [state.task] : [],
  } }));
  await page.route("**/api/source-policy-tasks/" + taskId, route => {
    const task = state.task;
    if (!task) return route.fulfill({ status: 404, json: { error: "任务已确认" } });
    state.reads++;
    if (state.staleOnRead) state.task = null;
    const result = { ...plan(task.operation, "CURRENT"), ...state.faultyDetail };
    return route.fulfill({ json: {
      task, inventoryRevision: state.revision, plan: task.blockedReason ? null : result, previousRules: [rule],
    } });
  });
  await page.route("**/api/source-policy-tasks/" + taskId + "/confirm", route => {
    state.confirmations.push(route.request().postDataJSON());
    if (state.conflict) return route.fulfill({ status: 409, json: { error: "任务已变化", code: "STATE_CONFLICT" } });
    state.task = null;
    return route.fulfill({ json: { confirmed: true, taskId: state.invalidReceipt ? "wrong" : taskId, inventoryRevision: state.revision } });
  });
  await login(page);
  return { state, newTask };
}

const editor = (page: Page) => page.locator("#sourcePolicyDialog");
const queue = (page: Page) => page.getByRole("dialog", { name: "手工规则任务", exact: true });
async function edit(page: Page) {
  await page.getByRole("button", { name: "编辑源地址出口映射 Branch exit", exact: true }).click();
  await expect(editor(page).getByRole("button", { name: "删除映射集" })).toBeEnabled();
}
async function openTasks(page: Page) {
  await page.getByRole("button", { name: "手工规则任务", exact: true }).click();
  await expect(queue(page).getByRole("button", { name: "核对最新任务" })).toBeVisible();
}
async function checkTask(page: Page) {
  await queue(page).getByRole("button", { name: "核对最新任务" }).click();
}
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

test("手工删除按已保存范围确认，空列表重新打开清理任务后才能复制和登记完成", async ({ page }) => {
  const { state } = await fixture(page);
  await edit(page);
  await editor(page).locator("#sourcePolicyLabel").fill("Uncommitted rename");
  await editor(page).locator("#sourcePolicyNodeScope .segmented-control").getByText("所有节点").click();
  let warning = "";
  page.once("dialog", async dialog => { warning = dialog.message(); await dialog.accept(); });
  await editor(page).getByRole("button", { name: "删除映射集" }).click();
  await expect(page.locator("#sourcePolicyDialogTitle")).toHaveText("系统规则清理");
  expect(warning).toContain("Branch exit");
  expect(warning).toContain("Branch router（local）");
  expect(warning).toContain("本机 1 个");
  expect(warning).toContain("尚未保存");
  expect(warning).not.toContain("Uncommitted rename");
  expect(warning).not.toContain("Other router");
  await expect(editor(page)).not.toContainText("Agent 节点已同步");
  await expect(editor(page)).not.toContainText("RECEIPT_FORBIDDEN");
  await expect(editor(page).getByRole("button", { name: "查看手工规则任务" })).toBeVisible();
  await editor(page).getByRole("button", { name: "完成", exact: true }).click();
  await page.reload();
  await sourceTab(page);
  await expect(page.getByTestId("resource-list-empty")).toContainText("尚无源地址出口映射");
  await expect(page.locator(".source-task-strip")).toContainText("1 项清理");
  await openTasks(page);
  await expect(queue(page)).toContainText("本机手工执行系统规则");
  await expect(queue(page)).toContainText(taskId);
  await expect(queue(page)).toContainText("本机 Local · 192.0.2.1 · /etc/bird/bird.conf");
  await expect(queue(page)).toContainText("2026-12-26 10:00:00.000 UTC");
  expect(state.reads).toBe(0);
  await expect(queue(page)).not.toContainText("CURRENT_");
  await checkTask(page);
  await expect(queue(page)).toContainText("CURRENT_CLEANUP");
  await expect(queue(page)).toContainText("CURRENT_PERSIST");
  await expect(queue(page).getByRole("region", { name: "计划清理" })).toContainText("198.51.100.0/24");
  const overflow = await queue(page).locator(".source-task-body").evaluate(el => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await queue(page).getByRole("button", { name: "复制清理脚本" }).click();
  await expect.poll(() => state.copy).toEqual(["CURRENT_CLEANUP"]);
  expect(state.reads).toBe(2);
  let completion = "";
  page.once("dialog", async d => { completion = d.message(); await d.dismiss(); });
  await queue(page).getByRole("button", { name: "确认已手工完成" }).click();
  expect(completion).toContain(taskId);
  expect(completion).toContain("本机 Local · 192.0.2.1 · /etc/bird/bird.conf");
  expect(completion).toContain("2026-12-26 10:00:00.000 UTC");
  expect(state.confirmations).toHaveLength(0);
  page.once("dialog", d => d.accept());
  await queue(page).getByRole("button", { name: "确认已手工完成" }).click();
  await expect(queue(page)).toContainText("当前没有待处理的手工任务");
  expect(state.confirmations).toEqual([{ inventoryRevision: 13, taskRevision: 13 }]);
  expect(state.writes).toEqual(["DELETE"]);
  expect(state.errors).toEqual([]);
});

test("旧 SSH 停用时提交响应丢失，原窗口仍能找回系统清理任务", async ({ page }) => {
  const { state } = await fixture(page, true);
  state.loseReceipt = true;
  await edit(page);
  await editor(page).locator('label[for="sourcePolicyEnabled"]').click();
  await editor(page).getByRole("button", { name: "预检并查看变更" }).click();
  await expect(editor(page).locator("#sourcePolicyPreflight")).toContainText("旧 SSH 手工");
  await expect(editor(page)).not.toContainText("PREVIEW_FORBIDDEN");
  page.once("dialog", d => d.accept());
  await editor(page).getByRole("button", { name: "确认应用" }).click();
  await expect(editor(page)).toContainText("提交结果待核对");
  await editor(page).getByRole("button", { name: "查看手工规则任务" }).click();
  await checkTask(page);
  await expect(queue(page)).toContainText("CURRENT_CLEANUP");
  await expect(queue(page)).toContainText("更新映射");
  await expect(queue(page)).toContainText("旧 SSH 手工");
  await expect(queue(page)).toContainText("原目标 SSH old.example:22 · 192.0.2.2");
  await queue(page).getByRole("button", { name: "关闭手工规则任务" }).click();
  await expect(editor(page).locator("#sourcePolicyEnabled")).not.toBeChecked();
  expect(state.writes).toEqual(["PUT"]);
  expect(state.saved?.enabled).toBe(false);
  expect(state.errors).toEqual([]);
});

test("节点身份变化的历史任务可核对旧规则，禁止展示脚本和复制", async ({ page }) => {
  const { state, newTask } = await fixture(page);
  state.task = { ...newTask("update"), blockedReason: "原节点已移除" };
  await openTasks(page);
  await expect(queue(page)).toContainText("原节点已移除");
  await checkTask(page);
  await expect(queue(page).getByRole("region", { name: "仅供比对" })).toContainText("198.51.100.0/24");
  await expect(queue(page)).toContainText("已隐藏执行内容");
  await expect(queue(page).getByRole("button", { name: /复制/ })).toHaveCount(0);
  await expect(queue(page)).not.toContainText("CURRENT_");
  expect(state.errors).toEqual([]);
});

test("任务版本独立推进时仍可核对，受阻的新应用任务不能提前完成", async ({ page }) => {
  const { state, newTask } = await fixture(page);
  state.task = {
    ...newTask("update"), taskRevision: state.revision + 1, action: "apply",
    canConfirm: false, blockedReason: "原节点的规则尚未核实。",
  };
  await openTasks(page);
  await expect(queue(page)).toContainText("应用规则");
  await checkTask(page);
  await expect(queue(page)).toContainText("暂不能确认完成");
  await expect(queue(page).getByRole("button", { name: /复制|确认已手工完成/ })).toHaveCount(0);
  expect(state.confirmations).toEqual([]);
  expect(state.errors).toEqual([]);
});

test("同数量的错误节点不能通过预检或删除回执核对", async ({ page }) => {
  const { state } = await fixture(page);
  await edit(page);
  state.mismatchPreview = true;
  await editor(page).getByRole("button", { name: "预检并查看变更" }).click();
  await expect(editor(page)).toContainText("节点或规则范围不一致");
  await expect(editor(page).getByRole("button", { name: "确认应用" })).toHaveCount(0);
  expect(state.writes).toHaveLength(0);
  state.misdirect = true;
  page.once("dialog", d => d.accept());
  await editor(page).getByRole("button", { name: "删除映射集" }).click();
  await expect(editor(page)).toContainText("提交结果待核对");
  await expect(editor(page)).not.toContainText("RECEIPT_FORBIDDEN");
  await expect(editor(page)).not.toContainText("BIRD 配置已删除");
  expect(state.writes).toEqual(["DELETE"]);
  expect(state.errors).toEqual([]);
});

test("手工任务禁止错误操作或在详情返回前已经完成的脚本", async ({ page }) => {
  const { state, newTask } = await fixture(page);
  state.task = newTask("update");
  state.faultyDetail = { operation: "delete" };
  await openTasks(page);
  await checkTask(page);
  await expect(queue(page)).toContainText("计划与手工任务不匹配");
  await expect(queue(page)).not.toContainText("CURRENT_");
  await expect(queue(page).getByRole("button", { name: "确认已手工完成" })).toHaveCount(0);
  await queue(page).getByRole("button", { name: "返回列表" }).click();
  state.faultyDetail = null;
  state.staleOnRead = true;
  await checkTask(page);
  await expect(queue(page)).toContainText("任务已变化或已被确认");
  await expect(queue(page)).not.toContainText("CURRENT_");
  expect(state.copy).toHaveLength(0);
  expect(state.confirmations).toHaveLength(0);
  expect(state.errors).toEqual([]);
});

test("手动确认传递两个版本，409 或不匹配回执后隐藏脚本并保留重新核对入口", async ({ page }) => {
  const { state, newTask } = await fixture(page);
  state.task = newTask("update");
  state.revision++;
  state.conflict = true;
  page.on("dialog", d => d.accept());
  await openTasks(page);
  await checkTask(page);
  await queue(page).getByRole("button", { name: "确认已手工完成" }).click();
  await expect(queue(page)).toContainText("任务已变化");
  await expect(queue(page)).not.toContainText("CURRENT_");
  expect(state.confirmations).toEqual([{ inventoryRevision: 13, taskRevision: 12 }]);
  state.conflict = false;
  state.invalidReceipt = true;
  await queue(page).getByRole("button", { name: "刷新任务" }).click();
  await checkTask(page);
  await queue(page).getByRole("button", { name: "确认已手工完成" }).click();
  await expect(queue(page)).toContainText("确认结果待核对");
  await expect(queue(page)).not.toContainText("CURRENT_");
  await queue(page).getByRole("button", { name: "刷新任务" }).click();
  await expect(queue(page)).toContainText("当前没有待处理的手工任务");
  expect(state.confirmations).toHaveLength(2);
  expect(state.errors).toEqual([]);
});

test("已生效计划在复制前重新核对，内容已变或已有待办时停止复制", async ({ page }) => {
  const { state, newTask } = await fixture(page);
  await edit(page);
  const read = editor(page).getByRole("button", { name: "读取已生效计划" });
  await read.click();
  await expect(editor(page)).toContainText("VERIFIED_APPLY");
  state.rejectCopy = true;
  const copy = editor(page).locator(".source-policy-systemd").getByRole("button", { name: "复制脚本" });
  await copy.click();
  await expect(editor(page)).toContainText("计划内容已变化");
  await expect(editor(page)).not.toContainText("VERIFIED_");
  await expect(editor(page)).not.toContainText("REPLACED_");
  expect(state.copy).toHaveLength(0);
  state.rejectCopy = false;
  await read.click();
  await expect(editor(page)).toContainText("VERIFIED_APPLY");
  state.task = newTask("update");
  await copy.click();
  await expect(queue(page).getByRole("button", { name: "核对最新任务" })).toBeVisible();
  await expect(editor(page)).not.toContainText("VERIFIED_");
  expect(state.copy).toHaveLength(0);
  expect(state.errors).toEqual([]);
});
