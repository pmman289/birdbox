import { expect, test, type Page } from "@playwright/test";
import { reviewHeaders, deploymentReport, manualTask, ruleChanges, scopeNodes } from "./review-fixtures";
import { signIn } from "./session";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

async function open(page: Page, tab: string, button: string) {
  await signIn(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resource" + tab + "Tab").click();
  await page.getByRole("button", { name: button, exact: true }).click();
}

test("Direct retains typed delimiters and sends normalized interface patterns", async ({ page }) => {
  await open(page, "Directs", "+ 添加 Direct");
  const input = page.getByLabel("手动填写接口或匹配规则");
  await page.locator("#systemProtocolLabel").fill("Direct");
  await input.pressSequentially("eth0, vlan*, eth0");
  expect(await input.inputValue()).toBe("eth0, vlan*, eth0");
  const request = page.waitForRequest(r => r.url().endsWith("/api/directs/preview"));
  await page.getByRole("button", { name: "预检并查看变更" }).click();
  expect((await request).postDataJSON().interfaces).toEqual(["eth0", "vlan*"]);
});

test("Pipe deletion uses the saved global scope even after clearing the draft", async ({ page }) => {
  const policy = { mode: "form", steps: [], filterId: null, inlineFilterSource: null, formAction: "all" };
  await page.route("**/api/dashboard**", async route => {
    const response = await route.fetch();
    const dashboard = await response.json();
    dashboard.inventory.pipeProtocols = [{ id: "shared", label: "Shared", name: "shared", family: "ipv4", nodeIds: null,
      table: { name: "master4", source: "existing" }, peerTable: { name: "shared4", source: "managed" },
      importPolicy: policy, exportPolicy: policy, enabled: true }];
    await route.fulfill({ response, json: dashboard });
  });
  await page.route("**/api/pipes/preview", route => route.fulfill({ headers: reviewHeaders(route), json: {
    valid: true, previewId: "ticket", candidateHash: "hash", resource: route.request().postDataJSON(),
    inventoryRevision: route.request().postDataJSON().inventoryRevision,
    configs: scopeNodes.map(node => ({
      nodeId: node.id, config: "ok", diff: node.id === "local" ? "+ protocol pipe shared" : "- protocol pipe shared",
      validation: { ok: true, stderr: "", stdout: "" },
    })),
  } }));
  await open(page, "Pipes", "编辑 Pipe shared");
  await page.locator("#pipeScope").selectOption("false");
  await page.locator("#pipeDialog").getByRole("button", { name: "清空" }).click();
  let message = "";
  page.once("dialog", async d => { message = d.message(); await d.dismiss(); });
  await page.getByRole("button", { name: "删除 Pipe" }).click();
  expect(message).toContain("2 个节点");
  const count = page.locator("#pipeDialog .protocol-save-hint");
  await expect(count).toContainText("2 个节点");
  await page.locator("#pipeDialog .pipe-node-option").first().click();
  await expect(count).toContainText("2 个节点");
  await page.locator("#pipeDialog").getByRole("button", { name: "预检配置" }).click();
  await expect(page.locator("#pipePreview")).toContainText("移除原配置");
  await expect(page.locator("#pipePreview")).toContainText("- protocol pipe shared");
  await expect(count).toContainText("2 个节点");
});

test("RPKI removal names the stored resource after an unsaved rename", async ({ page }) => {
  const saved = { id: "rtr", name: "saved_rtr", label: "Saved", enabled: true, nodeIds: ["local"], sourceType: "file",
    roa4Table: "roa_main", file4: "/etc/bird/roa4", roa6Table: null, file6: null };
  await page.route("**/api/dashboard**", async route => {
    const response = await route.fetch();
    const dashboard = await response.json();
    dashboard.inventory.rpki = [saved];
    await route.fulfill({ response, json: dashboard });
  });
  await page.route("**/api/rpki/editor-context*", route => route.fulfill({ json: { scopeNodes, inventoryRevision: 1, resource: saved, references: [] } }));
  await open(page, "Rpki", "编辑 RPKI saved_rtr");
  await page.locator("#rpkiName").fill("draft_rtr");
  let message = "";
  page.once("dialog", async d => { message = d.message(); await d.dismiss(); });
  await page.locator("#deleteRPKIButton").click();
  expect(message).toContain("saved_rtr");
  expect(message).not.toContain("draft_rtr");
});

async function createMapping(page: Page) {
  await open(page, "SourcePolicies", "+ 新增映射集");
  await page.locator("#sourcePolicyLabel").fill("Office");
  await page.locator("#sourcePolicyGroup0").fill("192.0.2.254");
  await page.locator("#sourcePolicySource0_0").fill("198.51.100.0/24");
  await page.locator("[for=sourcePolicyCopyInternal]").click();
}

test("source policy drafts and preflight results never offer executable plans", async ({ page }) => {
  await createMapping(page);
  const dialog = page.locator("#sourcePolicyDialog");
  await expect(dialog.locator(".source-policy-plan")).toBeVisible();
  expect(await dialog.locator("pre").allTextContents()).not.toEqual(expect.arrayContaining([expect.stringContaining("#!/bin/sh")]));
  await expect(dialog.getByRole("button", { name: "复制脚本" })).toHaveCount(0);
});

const editors = [
  { kind: "directs", tab: "Directs", add: "+ 添加 Direct", dialog: "systemProtocolDialog" },
  { kind: "kernels", tab: "Kernels", add: "+ 添加 Kernel", dialog: "systemProtocolDialog" },
  { kind: "rpki", tab: "Rpki", add: "+ 添加 RPKI", dialog: "rpkiDialog" },
  { kind: "source-policies", tab: "SourcePolicies", add: "+ 新增映射集", dialog: "sourcePolicyDialog" },
];
for (const { kind, tab, add, dialog } of editors) test(kind + " checks a lost create by reserved ID before another write", async ({ page }) => {
  const base = "/api/" + kind;
  let stored: Record<string, unknown> | null = null;
  const ids: (string | null)[] = [];
  const writes: string[] = [];
  await page.route("**" + base + "/editor-context*", route => {
    const id = new URL(route.request().url()).searchParams.get("id");
    ids.push(id);
    return route.fulfill({ json: { scopeNodes, inventoryRevision: stored ? 2 : 1, resource: id ? stored : null, references: [] } });
  });
  await page.route("**" + base + "/preview", route => {
    const body = route.request().postDataJSON();
    const resource = { ...body, id: body.id ?? "reserved" };
    return route.fulfill({ headers: reviewHeaders(route), json: { resource, valid: true, inventoryRevision: stored ? 2 : 1,
      previewId: "ticket", candidateHash: "hash", references: [],
      manualPlans: [{ ...ruleChanges(resource.id)[0], managedRules: [], operation: body.id ? "update" : "create", birdConfig: "BIRD" }],
      ruleChanges: ruleChanges(resource.id), configs: [{
        nodeId: "local", config: "ok", diff: "ok", validation: { ok: true, stdout: "", stderr: "" },
      }] } });
  });
  await page.route("**" + base, async route => {
    writes.push(route.request().method());
    stored = { ...route.request().postDataJSON(), id: "reserved" };
    if (kind === "rpki" || kind === "kernels") return route.fulfill({ status: 503, json: { code: "DEPLOYMENT_CLEANUP_PENDING", error: "清理待完成" } });
    return route.abort("connectionclosed");
  });
  await page.route("**" + base + "/reserved", async route => {
    writes.push(route.request().method());
    await route.fulfill({ status: 409, json: { code: "STATE_CONFLICT", error: "已变更" } });
  });
  if (kind === "source-policies") await createMapping(page);
  else {
    await open(page, tab, add);
    if (kind === "directs") await page.getByText("全部接口", { exact: true }).click();
    if (kind === "rpki") {
      await page.locator("#rpkiLabel").fill("Office");
      await page.locator("#rpkiRemote").fill("192.0.2.1");
    } else await page.locator("#systemProtocolLabel").fill("Office");
  }
  const editor = page.locator("#" + dialog);
  const inspect = editor.getByRole("button", { name: "预检并查看变更", exact: true });
  const apply = editor.getByRole("button", { name: "确认应用", exact: true });
  page.on("dialog", d => d.accept());
  await inspect.click();
  await apply.click();
  await expect(editor.getByRole("button", { name: "加载最新版本并对比" })).toBeVisible({ timeout: 2500 });
  await expect(inspect).toBeDisabled();
  expect(writes).toEqual(["POST"]);
  await editor.getByRole("button", { name: "加载最新版本并对比" }).click();
  await editor.getByRole("button", { name: /保留草稿.*重新预检/ }).click();
  expect(ids.at(-1)).toBe("reserved");
  await inspect.click();
  await apply.click();
  await expect.poll(() => writes).toEqual(["POST", "PUT"]);
});

for (const [tab, name, dialog, field] of [
  ["Pipes", "Pipe", "pipeDialog", "pipeTable"],
  ["Kernels", "Kernel", "systemProtocolDialog", "kernelBirdTable-ipv4"],
  ["Statics", "Static", "staticDialog", "staticTable"],
]) test(name + " offers manual entry when the table directory fails", async ({ page }) => {
  await page.route("**/api/pipes/tables", route => route.fulfill({ status: 503, json: { error: "目录离线" } }));
  await open(page, String(tab), "+ 添加 " + name);
  await expect(page.locator("#" + dialog)).toContainText("路由表目录暂时不可用", { timeout: 1800 });
  await page.locator("#" + field).fill("manual_table");
  await expect(page.locator("#" + field)).toHaveValue("manual_table");
});

test("manual source-policy commands require a fresh lookup even with a complete save or delete receipt", async ({ page }) => {
  const copied: string[] = [];
  await page.exposeFunction("capturePlan", (value: string) => copied.push(value));
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: (window as unknown as { capturePlan(value: string): Promise<void> }).capturePlan },
  }));
  const path = "**/api/source-policies";
  const saved = {
    id: "accepted_policy", label: "Office", nodeIds: ["local"], enabled: true, rulePriorityBase: 10020,
    groups: [{ id: "group1", egressAddress: "192.0.2.254", kernelTable: 50100, sources: ["198.51.100.0/24"], ruleSlot: 0 }],
    copyInternalRoutes: false, internalDefineIds: [],
  };
  let revision = 20;
  let passes = false;
  let changeDuringLookup = false;
  let pending: ReturnType<typeof manualTask> | null = null;
  const rule = {
    priority: 10020, kind: "source", source: "198.51.100.0/24", destination: null, table: 50100,
    egressAddress: "192.0.2.254", groupId: "group1",
  };
  const plan = (id: string, operation: string, marker: string) => ({
    resourceId: id, operation, resourceLabel: "Office", nodeId: "local", nodeName: "E2E Router", management: "local",
    platform: "linux", rules: operation === "delete" ? [] : [rule],
    managedRules: operation === "delete" ? [] : [rule], removeManagedRules: operation === "delete" ? [rule] : [],
    instructions: [marker + "_steps"], birdConfig: "BIRD",
    applyScript: operation === "delete" ? null : marker + "_apply", cleanupScript: marker + "_cleanup",
    systemdUnit: operation === "delete" ? null : marker + "_unit", systemdInstallScript: marker + "_install",
  });
  const tasksPath = "**/api/source-policy-tasks";
  await page.route(tasksPath, route => route.fulfill({ json: { inventoryRevision: revision, tasks: pending ? [pending] : [] } }));
  await page.route(tasksPath + "/task_" + saved.id, route => route.fulfill({ json: {
    inventoryRevision: revision, task: pending, previousRules: pending?.action === "cleanup" ? [rule] : [],
    plan: plan(saved.id, pending!.operation, pending?.action === "cleanup" ? "retired" : "confirmed"),
  } }));
  await page.route(tasksPath + "/task_" + saved.id + "/confirm", route => {
    expect(route.request().postDataJSON()).toEqual({ inventoryRevision: revision, taskRevision: pending!.taskRevision });
    pending = null;
    return route.fulfill({ json: { inventoryRevision: revision, taskId: "task_" + saved.id, confirmed: true } });
  });
  await page.route(path + "/editor-context*", route => route.fulfill({ json: {
    scopeNodes, inventoryRevision: revision, resource: new URL(route.request().url()).searchParams.get("id") ? saved : null,
  } }));
  await page.route(path + "/preview", route => {
    const body = route.request().postDataJSON();
    const id = body.id ?? (body.mode ? "tentative" : saved.id);
    return route.fulfill({ headers: reviewHeaders(route), json: {
      resource: { ...saved, id }, inventoryRevision: revision, valid: passes, previewId: "preview", candidateHash: "hash",
      configs: [{ nodeId: "local", diff: "+ BIRD", config: "BIRD", validation: { ok: passes, stderr: "", stdout: "" } }],
      manualPlans: [plan(id, body.id ? "update" : "create", "unsafe")], ruleChanges: ruleChanges(id),
    } });
  });
  await page.route(path, route => {
    pending = manualTask(saved.id, saved.label, "create", ++revision);
    return route.fulfill({ json: {
      resource: saved, deployment: deploymentReport(), inventory: { sourcePolicies: [saved] }, manualTasks: [pending],
      inventoryRevision: revision, manualPlans: [plan(saved.id, "create", "unverified_receipt")],
    } });
  });
  await page.route(path + "/" + saved.id + "/plan?nodeId=local", route => {
    const inventoryRevision = revision;
    if (changeDuringLookup) revision++;
    return route.fulfill({ json: { inventoryRevision, plan: plan(saved.id, "reconcile", "fetched") } });
  });
  await page.route(path + "/" + saved.id, route => {
    pending = manualTask(saved.id, saved.label, "delete", ++revision);
    return route.fulfill({ json: {
      deployment: deploymentReport(), inventoryRevision: revision, inventory: { sourcePolicies: [] },
      manualTasks: [pending], manualPlans: [plan(saved.id, "delete", "unverified_removal")],
    } });
  });
  await createMapping(page);
  const dialog = page.locator("#sourcePolicyDialog");
  page.on("dialog", d => d.accept());
  await expect(dialog.locator(".source-policy-plan")).toBeVisible();
  const inspect = dialog.getByRole("button", { name: "预检并查看变更" });
  await inspect.click();
  await expect(dialog.locator("#sourcePolicyPreflight")).toContainText("预检未通过");
  await expect(dialog).not.toContainText("unsafe_");
  await expect(dialog.getByRole("button", { name: /复制脚本/ })).toHaveCount(0);
  passes = true;
  await inspect.click();
  const apply = dialog.getByRole("button", { name: "确认应用" });
  await expect(apply).toBeEnabled();
  await expect(dialog).not.toContainText("unsafe_");
  await apply.click();
  await expect(dialog).toContainText("提交时有 1 项待手工处理");
  await expect(dialog).not.toContainText("unverified_receipt");
  const tasks = page.locator("dialog.source-task-dialog");
  const check = async () => {
    await dialog.getByRole("button", { name: "查看手工规则任务" }).click();
    await tasks.getByRole("button", { name: "核对最新任务" }).click();
  };
  await check();
  await expect(tasks).toContainText("confirmed_apply");
  await expect(tasks).toContainText("confirmed_install");
  await tasks.locator(".source-policy-systemd").getByRole("button", { name: "复制脚本" }).click();
  await expect.poll(() => copied).toEqual(["confirmed_install"]);
  await tasks.getByRole("button", { name: "确认已手工完成" }).click();
  await expect(tasks).toContainText("当前没有待处理的手工任务");
  await tasks.getByRole("button", { name: "关闭", exact: true }).click();
  await page.locator("#sourcePolicyLabel").fill("Revised");
  await expect(dialog).not.toContainText("confirmed_");
  await page.locator("#sourcePolicyLabel").fill("Office");
  await dialog.getByRole("button", { name: "读取已生效计划" }).click();
  await expect(dialog).toContainText("fetched_install");
  // The inventory changes while the next per-node plan request is in flight.
  changeDuringLookup = true;
  await page.locator("#sourcePolicyLabel").fill("Revised again");
  await page.locator("#sourcePolicyLabel").fill("Office");
  await dialog.getByRole("button", { name: "读取已生效计划" }).click();
  await expect(dialog).toContainText("请先核对最新配置");
  await expect(dialog).not.toContainText("fetched_");
  await expect(dialog.getByRole("button", { name: "复制脚本" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "保留草稿并重新预检" }).click();
  await dialog.getByRole("button", { name: "删除映射集" }).click();
  await expect(dialog.locator("#sourcePolicyDialogTitle")).toHaveText("系统规则清理");
  await expect(dialog).not.toContainText("unverified_removal");
  await check();
  await expect(tasks).toContainText("retired_cleanup");
  await expect(tasks).toContainText("retired_install");
  await expect(dialog).not.toContainText("fetched_");
});

test("an invalid comparison cannot release a lost Direct create, an absent record can", async ({ page }) => {
  const targets: string[] = [];
  let creates = 0;
  await page.route("**/api/directs/editor-context*", route => {
    const id = new URL(route.request().url()).searchParams.get("id");
    if (id) targets.push(id);
    const resource = id && targets.length === 1 ? { id: "different" } : null;
    return route.fulfill({ json: { scopeNodes, inventoryRevision: 3, resource } });
  });
  await page.route("**/api/directs/preview", route => route.fulfill({ headers: reviewHeaders(route), json: {
    valid: true, previewId: "ticket", candidateHash: "hash", inventoryRevision: 3,
    resource: { ...route.request().postDataJSON(), id: "reserved" },
    configs: [{ nodeId: "local", diff: "+ protocol direct", config: "protocol direct", validation: { ok: true } }],
  } }));
  await page.route("**/api/directs", route => {
    creates++;
    const resource = { ...route.request().postDataJSON(), id: "different" };
    return route.fulfill({ status: 200, json: creates === 1 ? {} : {
      inventoryRevision: 4, resource, inventory: { directProtocols: [resource] }, deployment: deploymentReport(),
    } });
  });
  await open(page, "Directs", "+ 添加 Direct");
  const dialog = page.locator("#systemProtocolDialog");
  const inspect = dialog.getByRole("button", { name: "预检并查看变更" });
  const apply = dialog.getByRole("button", { name: "确认应用" });
  const compare = dialog.getByRole("button", { name: "加载最新版本并对比" });
  page.on("dialog", d => d.accept());
  await page.locator("#systemProtocolLabel").fill("Retained");
  await page.getByText("全部接口", { exact: true }).click();
  await inspect.click();
  await apply.click();
  await compare.click();
  await expect(dialog).toContainText("无法确认最新库存版本或资源编号");
  await expect(inspect).toBeDisabled();
  await compare.click();
  await dialog.getByRole("button", { name: "保留草稿，作为新资源预检" }).click();
  expect(targets).toEqual(["reserved", "reserved"]);
  await expect(page.locator("#systemProtocolLabel")).toHaveValue("Retained");
  await inspect.click();
  await apply.click();
  await expect.poll(() => creates).toBe(2);
  await expect(compare).toBeVisible();
  await expect(inspect).toBeDisabled();
  await compare.click();
  await expect(dialog).toContainText("保留草稿，作为新资源预检");
  expect(targets).toEqual(["reserved", "reserved", "reserved"]);
});
