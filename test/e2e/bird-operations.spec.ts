import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { birdCommand } from "../../packages/contracts/src/bird-command";
import { birdControls, type BirdQuery, type BirdQueryResult } from "../../packages/contracts/src/bird-operations";
import type { DashboardResponse } from "../../packages/contracts/src/api";
import { reviewHeaders } from "./review-fixtures";
import { signIn } from "./session";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

const label = "Transit_Europe_North_Primary_Secondary_Long_Protocol_02";
function button(scope: Locator | Page, name: string) {
  return scope.getByRole("button", { name, exact: true });
}
async function fixture(page: Page, intercept?: (result: BirdQueryResult, route: Route) => Promise<boolean>) {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await signIn(page);
  const dashboard: DashboardResponse = await (await page.request.get("/api/dashboard")).json();
  const revision = dashboard.inventoryRevision!;
  const calls: BirdQueryResult[] = [];
  await page.route("**/api/nodes/*/bird/query?**", async route => {
    const url = new URL(route.request().url());
    const nodeId = url.pathname.split("/")[3]!;
    const node = dashboard.inventory.nodes.find(item => item.id === nodeId)!;
    const op = url.searchParams.get("op") as BirdQuery;
    url.searchParams.delete("op");
    const args = Object.fromEntries(url.searchParams);
    const command = birdCommand(op, args);
    const name = nodeId === "edge" ? "Remote_device1" : label;
    const data: BirdQueryResult = {
      op, command: command.text, nodeId, inventoryRevision: revision, checkedAt: new Date().toISOString(),
      truncated: false, empty: false, output: "Daemon is up and running",
    };
    if (op === "status") data.output = `BIRD 2.17.5\nRouter ID is ${node.routerId}\nLast reboot on 2025-01-01 18:00:00\nLast reconfiguration on 2025-01-02 08:00:00\nDaemon is up and running`;
    if (op === "service-status") data.output = "Manager=systemd\nUnit=bird.service\nActiveState=active";
    if (op === "details") {
      data.output = `Name Proto Table State Since Info\n${name} BGP --- up 12:30 Established\n  Channel ipv6\n    Table: branch_v6`;
      data.protocols = [{
        name, type: "BGP", table: "---", state: "up", since: "2025-12-25 12:30:00", info: "Established", disabled: false,
        channels: [{ name: "ipv6", table: "branch_v6", state: "UP", imported: 1200000, exported: 83, filtered: null }],
      }];
    }
    if (op === "symbols") data.symbols = [{ name: "branch_v6", kind: "routing table" }];
    if (op === "routes") {
      data.output = `Table branch_v6:\n2001:db8:${args.page || 1}::/48 unicast [${name} 12:30] * (100)\n    via fe80::2 on eth5`;
      if (args.summary !== "count") {
        data.page = Number(args.page || 1);
        data.truncated = data.page === 1;
      }
    }
    calls.push(data);
    if (!(await intercept?.(data, route))) await route.fulfill({ json: data });
  });
  const workspace = page.locator("#birdWorkspace");
  return { errors, revision, workspace, calls, dashboard };
}

test("BIRD 运维从节点直达，切换节点后迟到的协议不可覆盖当前节点，刷新只保存节点位置", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { errors, workspace, calls } = await fixture(page, async data => {
    if (data.nodeId === "local" && data.op === "details") await gate;
    return false;
  });
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourceNodesTab").click();
  await button(page, "BIRD 运维 E2E Router").click();
  await expect(workspace).toContainText("正在读取全部协议");
  await workspace.getByLabel("运维节点").selectOption("edge");
  const list = workspace.locator(".bo-protocol-list");
  await expect(list).toContainText("Remote_device1");
  release();
  await button(workspace, "刷新协议").click();
  await expect(list).not.toContainText(label);
  expect(calls.some(row => row.nodeId === "local" && row.op === "details")).toBe(true);
  await button(workspace, "命令输入").click();
  await workspace.getByLabel("输入 BIRD 命令").fill("show protocols all Remote_device1");
  await page.reload();
  await expect(workspace).toBeVisible();
  await expect(workspace.getByLabel("运维节点")).toHaveValue("edge");
  await expect(list).toContainText("Remote_device1");
  await button(workspace, "命令输入").click();
  await expect(workspace.getByLabel("输入 BIRD 命令")).toHaveValue("");
  expect(errors).toEqual([]);
});

test("BIRD 运维路由分页严格对应当前前缀与通道，错误不得当作空表", async ({ page }) => {
  const { errors, workspace, calls } = await fixture(page, async (data, route) => {
    if (data.op === "routes" && data.command.includes("noexport")) {
      await route.fulfill({ status: 502, json: { code: "BIRD_COMMAND_REJECTED", error: "未启用通道" } });
      return true;
    }
    if (data.op === "routes" && data.command.includes("filtered")) data.page = 42;
    return false;
  });
  await page.locator("#birdWorkspaceTab").click();
  await expect(workspace.locator(".bo-protocol-list")).toContainText(label);
  await button(workspace, "查导出").click();
  const form = workspace.locator(".bo-route-layout");
  await expect(form.locator(".bo-output")).toContainText("show route export " + label);
  await form.getByLabel("目标 IP 或前缀").fill("2001:db8::/32");
  await form.getByLabel("匹配方式").selectOption("in");
  await form.getByLabel("目标通道").selectOption("ipv6");
  await form.getByLabel("策略条件").selectOption("community");
  await form.getByLabel("筛选值").fill("64500:123");
  await expect(button(form, "下一页")).toBeDisabled();
  await button(form, "查询路由").click();
  await expect(form.locator(".bo-output")).toContainText(`show route in 2001:db8::/32 export ${label}.ipv6 where (64500,123) ~ bgp_community`);
  await button(form, "下一页").click();
  await expect(form.locator("pre")).toContainText("2001:db8:2::/48");
  await expect(button(form, "下一页")).toBeDisabled();
  expect(calls.at(-1)?.page).toBe(2);
  await form.getByLabel("路由视图").selectOption("noexport");
  await button(form, "查询路由").click();
  await expect(form.getByRole("alert")).toContainText("未启用通道");
  await expect(form).not.toContainText("未找到");
  await form.getByLabel("路由视图").selectOption("");
  await form.getByLabel("被过滤").check();
  await button(form, "查询路由").click();
  await expect(form.getByRole("alert")).toContainText("无法核对");
  await expect(form.locator(".bo-output")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("BIRD 运维拒绝错配的预检和成功回执，未知结果不得自动重复提交", async ({ page }) => {
  const { workspace, errors, revision, dashboard } = await fixture(page);
  let good = false;
  let writes = 0;
  const ticket = { previewId: randomUUID(), candidateHash: "c".repeat(64) };
  const node = dashboard.inventory.nodes.find(item => item.id === "local")!;
  const details = {
    ...ticket, op: "disable", nodeId: node.id, nodeName: node.name, inventoryRevision: revision,
    checkedAt: new Date().toISOString(), command: "disable " + label, protocolName: label,
  };
  await page.route("**/api/nodes/local/bird/control/preview", route => route.fulfill({
    headers: reviewHeaders(route),
    json: { ...details, valid: true, risk: birdControls.disable[2], before: "运行中", protocolName: good ? label : "other" },
  }));
  await page.route("**/api/nodes/local/bird/control", route => {
    writes++;
    return route.fulfill({ json: { ...details, outcome: "verified", output: "ok", readback: "", message: "已停用", nodeId: "edge" } });
  });
  await page.locator("#birdWorkspaceTab").click();
  await button(workspace, "停用协议").click();
  const dialog = workspace.locator(".bo-dialog");
  await expect(dialog.getByRole("alert")).toContainText("预检信息不匹配");
  await expect(button(dialog, "确认停用协议")).toHaveCount(0);
  good = true;
  await button(dialog, "重试").click();
  await button(dialog, "确认停用协议").click();
  await expect(dialog).toContainText("切勿直接重复提交");
  await expect(dialog).not.toContainText("回读已核实");
  await expect(button(dialog, "确认停用协议")).toHaveCount(0);
  await button(dialog, "关闭").click();
  await button(workspace, "刷新协议").click();
  expect(writes).toBe(1);
  expect(errors).toEqual([]);
});

test("BIRD 运维保留跨工作区草稿，切换设备前确认，冲突预检不可发布", async ({ page }) => {
  const { workspace, errors } = await fixture(page);
  const edits: string[] = [];
  await page.route("**/api/nodes/local/bird/config/preview", route => {
    edits.push(route.request().postDataJSON().extension.preamble);
    return route.fulfill({ headers: reviewHeaders(route), json: {
      ...route.request().postDataJSON(), valid: true, previewId: randomUUID(), candidateHash: "f".repeat(64),
      affectedNodeIds: ["edge"], rulesNodeIds: [], manualRules: [], configs: [], sections: ["birdExtensions"],
    } });
  });
  await page.locator("#birdWorkspaceTab").click();
  await button(workspace, "受管配置").click();
  const editor = workspace.locator(".bo-editor textarea");
  await editor.fill("ipv6 table local_test;");
  await page.locator("#auditWorkspaceTab").click();
  await page.locator("#birdWorkspaceTab").click();
  await expect(editor).toHaveValue("ipv6 table local_test;");
  page.once("dialog", d => d.dismiss());
  await workspace.getByLabel("运维节点").selectOption("edge");
  await expect(workspace.getByLabel("运维节点")).toHaveValue("local");
  await button(workspace, "预检原生配置").click();
  const modal = workspace.locator(".bo-dialog");
  await expect(modal).toContainText("无法确认配置预检的目标");
  await expect(button(modal, "确认发布原生配置")).toHaveCount(0);
  await modal.press("Escape");
  await expect(editor).toHaveValue("ipv6 table local_test;");
  expect(edits).toEqual(["ipv6 table local_test;"]);
  page.once("dialog", d => d.accept());
  await workspace.getByLabel("运维节点").selectOption("edge");
  await expect(editor).toHaveValue("");
  expect(errors).toEqual([]);
});

test("BIRD 运维各功能区长名称、手机、窄桌面与深色主题无页面溢出", async ({ page, isMobile }, info) => {
  const { workspace, errors } = await fixture(page);
  await page.locator("#birdWorkspaceTab").click();
  await expect(workspace.locator(".bo-row").first()).toBeVisible();
  await page.locator("#themeToggle").click();
  const widths = isMobile ? [320, 390, 620, 701] : [851, 970, 1111, 1181, 1331, 1411, 1600];
  for (const name of ["运行协议", "路由查询", "诊断工具", "服务与日志", "受管配置", "历史版本", "批量巡检"]) {
    await button(workspace.locator(".bo-sections"), name).click();
    for (const width of widths) {
      await page.setViewportSize({ width, height: 820 });
      const overflow = await workspace.evaluate(el => {
        const selectors = [".bo-box", ".bo-sections", ".bo-overview", ".bo-target", ".bo-top", ".bo-output", ".bo-row", ".bo-heading"];
        return [...el.querySelectorAll(selectors.join(",")), document.documentElement].filter(item =>
          item.clientWidth > 0 && item.scrollWidth > item.clientWidth + 1
        ).map(item => [item.className, item.clientWidth, item.scrollWidth]);
      });
      expect.soft(overflow, name + " · " + width).toEqual([]);
    }
    if (name === "运行协议") await page.screenshot({ path: info.outputPath("dark-overview.png"), scale: "css", fullPage: true, animations: "disabled" });
  }
  expect(errors).toEqual([]);
});

test("整文件实例显示可用的维护路径，缺少绑定时不尝试访问系统服务", async ({ page }) => {
  const { workspace, errors, calls, dashboard } = await fixture(page);
  expect(dashboard.inventory.nodes.find(n => n.id === "local")?.deploymentMode).toBe("legacy");
  await page.locator("#birdWorkspaceTab").click();
  await button(workspace, "服务与日志").click();
  await expect(workspace.locator(".bo-service")).toContainText("整文件实例未绑定系统服务");
  await expect(button(workspace, "启动服务")).toHaveCount(0);
  await expect(button(workspace, "读取日志")).toHaveCount(0);
  await button(workspace, "离线语法检查").click();
  await expect(workspace.locator(".bo-service .bo-output")).toContainText("bird -p");
  await button(workspace, "核对受管文件").click();
  await expect(button(workspace, "预检重新同步")).toBeEnabled();
  await expect(button(workspace, "预检离线修复")).toHaveCount(0);
  await button(workspace, "命令输入").click();
  await workspace.getByLabel("输入 BIRD 命令").fill("service start");
  await expect(workspace.locator(".bo-diagnostics")).toContainText("未绑定 BIRD 系统服务");
  expect(calls.filter(c => c.op === "service-status" || c.op === "logs")).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("BIRD 运维综合巡检保留部分证据，只重查勾选的未完成节点", async ({ page }) => {
  let failConfig = true;
  let wait: Promise<void> | undefined;
  const { dashboard, workspace, calls, errors } = await fixture(page, async (data, route) => {
    if (data.nodeId === "edge" && data.op === "config-status" && failConfig) {
      await route.fulfill({ status: 502, json: { error: "无法取得重载状态" } });
      return true;
    }
    if (data.nodeId === "edge" && data.op === "status" && wait) await wait;
    return false;
  });
  await page.locator("#birdWorkspaceTab").click();
  const list = workspace.locator(".bo-protocol-list");
  await expect(list).toContainText(label);
  for (const term of ["正常", "up", "ipv6", "branch_v6", "Established"]) {
    await list.getByLabel("搜索协议实例").fill(term);
    await expect(list).toContainText(label);
  }
  await list.getByLabel("搜索协议实例").fill("down");
  await expect(list).toContainText("没有匹配的协议");
  await button(workspace, "批量巡检").click();
  const fleet = workspace.locator(".bo-fleet");
  const start = fleet.getByRole("button", { name: /^开始巡检/ });
  const retry = button(fleet, "重查未完成 · 1 个节点");
  await start.click();
  await expect(retry).toBeEnabled();
  const edge = dashboard.inventory.nodes.find(node => node.id === "edge")!;
  const row = fleet.locator(".bo-report-row").filter({ hasText: edge.name });
  await expect(row).toContainText("部分获取");
  await expect(row).toContainText("配置状态未获取");
  await expect(row).toContainText("1 个协议");
  await row.locator("summary").first().click();
  await expect(row.locator("pre")).toContainText("无法取得重载状态");
  await expect(row.locator("pre")).toContainText("Remote_device1");
  await expect(row.locator("pre")).toContainText("Router ID is " + edge.routerId);
  await fleet.getByLabel("只看需核对的结果").check();
  await expect(fleet.locator(".bo-report-row")).toHaveCount(1);
  const select = fleet.getByRole("checkbox", { name: edge.name, exact: true });
  await select.uncheck();
  await expect(retry).toHaveCount(0);
  await select.check();
  failConfig = false;
  const previous = calls.length;
  let release!: () => void;
  wait = new Promise<void>(resolve => { release = resolve; });
  await retry.click();
  await expect.poll(() => calls.length).toBe(previous + 1);
  await button(fleet, "取消巡检").click();
  await expect(row).toContainText("已取消");
  release();
  wait = undefined;
  await retry.click();
  await expect(start).toBeEnabled();
  await expect(retry).toHaveCount(0);
  await expect(row).toContainText("完成");
  await expect(row).not.toContainText("未获取");
  expect(calls.slice(previous).map(call => call.nodeId + "/" + call.op)).toEqual([
    "edge/status", "edge/status", "edge/config-status", "edge/details",
  ]);
  expect(errors).toEqual([]);
});
