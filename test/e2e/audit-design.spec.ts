import { expect, test } from "@playwright/test";
import type { AuditEntry } from "@birdbox/contracts/audit";
import { signIn } from "./session";

test.use({ timezoneId: "Asia/Hong_Kong" });
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

test("审计按本机日期分组，异常详情可逐条核对且不重复查询", async ({ page, isMobile }, info) => {
  const base: AuditEntry = {
    id: "4", actor: "admin", occurredAt: "2026-12-26T16:00:02.800Z", status: 202,
    method: "POST", path: "/api/agent/upgrades/batch", outcome: "success", result: "accepted",
    requestId: "4b9cf41c-76e4-41e1-a481-e4346690cd45", detail: null,
    remoteAddress: "192.0.2.1", userAgent: "Browser",
  };
  const events: AuditEntry[] = [
    base,
    { ...base, id: "3", requestId: "1d3470cd-98bb-44cb-bfd0-921e087e4911", status: 200,
      occurredAt: "2026-12-26T16:00:00.123Z", path: "/api/ibgp-domains/preview", outcome: "error", result: "preflight_failed" },
    { ...base, id: "2", requestId: "3f674bc2-dace-4549-a009-a93f67a63330", status: 200,
      occurredAt: "2026-12-26T15:59:59.000Z", path: "/api/auth/login", actor: "anonymous", result: undefined },
    { ...base, id: "1", requestId: "83c91991-3076-4b60-a4ce-2d8b1eb51366", status: 503,
      occurredAt: "2026-12-26T15:56:54.328Z", path: "/api/ospf", action: "apply_ospf", outcome: "error", result: "commit_unknown",
      remoteAddress: "2001:0db8:9876:01ab:cdef:1111:2222:3333", userAgent: "a".repeat(256) },
  ];
  let requests = 0;
  await page.route("**/api/audit/page?**", route => {
    requests++;
    return route.fulfill({ json: { events, nextBefore: null } });
  });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: isMobile ? "reduce" : "no-preference" });
  await signIn(page);
  if (isMobile) await page.setViewportSize({ width: 320, height: 690 });
  await page.locator("#auditWorkspaceTab").click();
  const days = page.locator(".audit-columns");
  await expect(days).toHaveCount(2);
  await expect(days.first()).toContainText("2026/12/27");
  await expect(days.last()).toContainText("2026/12/26");
  await expect(page.locator(".audit-row").nth(1)).toContainText("00:00:00.123");
  await expect(page.locator(".audit-row").first()).toContainText("已受理 · 202");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: info.outputPath("audit-timeline.png"), animations: "disabled", scale: "css" });

  const issues = page.getByRole("button", { name: "查看 2 条异常" });
  await issues.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("预检 iBGP 域");
  await expect(dialog).toContainText("预检未通过 · HTTP 200");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (id: string) => { document.body.dataset.auditCopy = id; } },
    });
  });
  await dialog.getByRole("button", { name: "复制请求编号" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-audit-copy", events[1]!.requestId);
  await expect(dialog).toContainText("请求编号已复制");
  await dialog.getByRole("button", { name: "下一条" }).click();
  await expect(dialog).not.toContainText("请求编号已复制");
  await expect(dialog).toHaveAccessibleName("应用 OSPF 配置");
  await expect(dialog).toContainText("避免重复提交");
  await expect(dialog.getByRole("button", { name: "下一条" })).toBeDisabled();
  expect(await dialog.locator(".audit-detail-body").evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await page.screenshot({ path: info.outputPath("audit-issues.png"), animations: "disabled", scale: "css" });
  await page.keyboard.press("ArrowLeft");
  await expect(dialog).toHaveAccessibleName("预检 iBGP 域");
  await page.keyboard.press("Escape");
  await expect(issues).toBeFocused();
  await page.locator(".audit-row").first().click();
  await expect(dialog).toHaveAccessibleName("批量升级 Agent");
  await expect(dialog).toContainText("核对实际运行版本");
  await page.keyboard.press("ArrowRight");
  await expect(dialog).toHaveAccessibleName("预检 iBGP 域");
  await page.keyboard.press("Escape");
  expect(requests).toBe(1);
  events.splice(1);
  await page.getByRole("button", { name: "刷新记录" }).click();
  await expect(page.locator(".audit-summary")).toContainText("1 条已受理，升级结果需另行核对");
  await expect(page.locator(".audit-summary")).not.toContainText("无失败");
});

test("审计折叠同一候选的相邻预检，展开后可复制各请求，再按节点和时间精确查询", async ({ page }) => {
  const events = [3, 2, 1].map(id => ({
    id: String(id), actor: "admin", occurredAt: "2026-12-26T16:00:02.800Z", status: 200,
    method: "POST", path: "/api/sessions/preview", outcome: "success",
    requestId: "4b9cf41c-76e4-41e1-a481-e4346690cd4" + id, detail: null, stage: id === 1 ? "manual_preview" : "auto_preview",
    previewGroup: "abc1".repeat(8), objectId: "ix_north", nodeIds: ["edge"], remoteAddress: null, userAgent: null,
  }));
  let query = new URLSearchParams();
  await page.route("**/api/audit/page?**", route => {
    query = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: { events, nextBefore: null } });
  });
  await signIn(page);
  await page.locator("#auditWorkspaceTab").click();
  await expect(page.locator(".audit-row:visible")).toHaveCount(2);
  await page.getByRole("button", { name: "展开 2 次相同预检" }).click();
  await expect(page.locator(".audit-row:visible")).toHaveCount(3);
  await page.locator(".audit-row").nth(1).click();
  await expect(page.locator(".audit-dialog")).toContainText(events[1]!.requestId);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async (value: string) => { document.body.dataset.copied = value; } },
  }));
  await page.getByRole("button", { name: "复制请求编号" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", events[1]!.requestId);
  await page.getByRole("button", { name: "关闭操作详情" }).click();
  await page.locator(".audit-more summary").click();
  await page.getByLabel("节点 ID", { exact: true }).fill("edge");
  await page.getByLabel("对象 ID", { exact: true }).fill("ix_north");
  await page.getByLabel("操作阶段").selectOption("auto_preview");
  await page.getByLabel("起始时间").fill("2026-12-27T00:00");
  await page.getByRole("button", { name: "查询", exact: true }).click();
  await expect.poll(() => query.get("from")).toBe("2026-12-26T16:00:00.000Z");
  expect(query.get("nodeId")).toBe("edge");
  expect(query.get("objectId")).toBe("ix_north");
  expect(query.get("stage")).toBe("auto_preview");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});


test("节点退役后在审计按 ID 查询、导出交接清单并单独核对主机清理", async ({ page }) => {
  const id = "ffeeddcc-aaaa-bbbb-cccc-123456789012";
  const entry = {
    nodeId: "router_east", requestId: id, transport: "agent", deploymentMode: "include",
    managedConfig: "cleared", recordedAt: "2026-12-26T16:00:00.000Z", checkedAt: null as string | null, openWrt: false,
  };
  const audit = {
    id: "7", actor: "admin", occurredAt: entry.recordedAt, status: 200, method: "DELETE", path: "/api/nodes/router_east",
    outcome: "success", requestId: id, detail: null, nodeIds: [entry.nodeId], remoteAddress: null, userAgent: null,
  };
  await page.route("**/api/audit/page?**", route => route.fulfill({ json: { events: [audit], nextBefore: null } }));
  await page.route("**/api/retirements**", route => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON()).toEqual({ confirmed: true, nodeId: entry.nodeId });
      expect(route.request().url()).toContain("/" + id + "/confirm");
      entry.checkedAt = "2026-12-27T16:01:00.000Z";
      return route.fulfill({ json: { entry } });
    }
    return route.fulfill({ json: { entries: [entry] } });
  });
  await signIn(page);
  await page.locator("#auditWorkspaceTab").click();
  await page.locator(".audit-row").click();
  const inspector = page.locator(".audit-dialog");
  await expect(inspector).toContainText("受管配置已清空");
  await expect(inspector).toContainText("主机清理待人工核对");
  await expect(inspector).toContainText("birdbox-agent");
  await expect(inspector).toContainText("对应 include");
  const download = page.waitForEvent("download");
  await inspector.getByRole("button", { name: "导出交接清单" }).click();
  expect((await download).suggestedFilename()).toContain("router_east");
  await inspector.getByRole("button", { name: "关闭操作详情" }).click();
  await page.reload();
  await page.locator("#auditWorkspaceTab").click();
  await page.locator(".audit-retirements summary").click();
  await page.getByLabel("按节点 ID 查交接").fill("router");
  await expect(page.locator(".audit-retirements")).toContainText("没有符合条件");
  await page.getByLabel("按节点 ID 查交接").fill("router_east");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "确认主机清理已核对" }).click();
  await expect(page.locator(".audit-retirements")).toContainText("主机清理已人工核对");
  await page.locator(".audit-row").click();
  await expect(inspector).toContainText("主机清理已人工核对");
  await expect(inspector.getByRole("button", { name: "确认主机清理已核对" })).toHaveCount(0);
});
