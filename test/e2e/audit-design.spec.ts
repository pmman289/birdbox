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
