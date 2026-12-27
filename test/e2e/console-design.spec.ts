import { expect, test } from "@playwright/test";
import type { DashboardResponse } from "../../packages/contracts/src/api";
import { signIn } from "./session";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

test("初始化需要令牌和错误提示时，飞鸟、表单与短屏操作均可见", async ({ page, isMobile }, info) => {
  await page.route("**/api/auth/status", route => route.fulfill({
    json: { configured: false, authenticated: false, setupTokenRequired: true },
  }));
  await page.setViewportSize(isMobile ? { width: 320, height: 690 } : { width: 881, height: 660 });
  await page.goto("/");
  await expect(page.locator("#authSetupToken")).toBeVisible();
  await page.locator("#authPassword").fill("test-first-password");
  await page.locator("#authConfirmation").fill("test-other-password");
  await page.locator("#authSetupToken").fill("test-setup-token");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#authError")).toBeVisible();
  await expect(page.locator("#authConfirmation")).toBeFocused();
  await page.screenshot({ path: info.outputPath("setup.png"), animations: "disabled", scale: "css", fullPage: true });
  expect(await page.evaluate(() => {
    const bird = document.querySelector(".swift")!.getBoundingClientRect();
    const panel = document.querySelector(".auth-panel")!.getBoundingClientRect();
    return document.documentElement.scrollWidth <= innerWidth && (bird.bottom < panel.top || bird.right < panel.left);
  })).toBe(true);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator("#authSubmitButton").scrollIntoViewIfNeeded();
  await expect(page.locator("#authSubmitButton")).toBeInViewport({ ratio: 1 });
});

test("长状态计数下的导航无重叠，节点菜单保留当前草稿", async ({ page, isMobile }, info) => {
  await page.route("**/api/dashboard**", async route => {
    const upstream = await route.fetch();
    const data: DashboardResponse = await upstream.json();
    delete data.healthScope;
    Object.assign(data.health, { onlineNodes: 15, totalNodes: 15, activeSessions: 128, normalSessions: 125 });
    await route.fulfill({ response: upstream, json: data });
  });
  await signIn(page);
  const summary = page.locator("#globalState");
  await expect(summary).toContainText("15/15 节点在线");
  const screens = isMobile ? [320, 350, 360, 374, 375, 390, 700, 701, 768] : [844, 900, 1080, 1081, 1180, 1181, 1280, 1330, 1331, 1366, 1410, 1411, 1440, 1920];
  for (const width of screens) {
    await page.setViewportSize({ width, height: width === 844 ? 390 : 844 });
    const issues = await page.locator(".header-inner").evaluate(header => {
      const rects = [...header.querySelectorAll(".brand-block, .workspace-tab, .header-actions > button, #globalState")];
      const boxes = rects.map(item => item.getBoundingClientRect());
      return rects.filter((item, i) => {
        const box = boxes[i]!;
        return box.left < 0 || box.right > innerWidth + 1 || box.height < 30 || box.width < 30 ||
          item.scrollWidth > item.clientWidth + 1 || boxes.some((other, j) => i !== j &&
            Math.min(box.right, other.right) - Math.max(box.left, other.left) > 1 &&
            Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 1);
      }).map(item => item.id || item.className);
    });
    expect.soft(issues, "导航宽度 " + width).toEqual([]);
  }
  await page.setViewportSize(isMobile ? { width: 360, height: 800 } : { width: 1331, height: 870 });
  await page.locator("#session-localAddress").fill("192.0.2.85");
  await summary.click();
  const menu = page.getByRole("region", { name: "节点状态详情" });
  await expect(menu).toContainText("包含 eBGP 和 iBGP");
  await expect(menu).toBeInViewport({ ratio: .99 });
  await summary.press("Tab");
  const node = menu.getByRole("button").first();
  await expect(node).toBeFocused();
  await page.screenshot({ path: info.outputPath("node-status.png"), animations: "disabled", scale: "css" });
  await node.press("Escape");
  await expect(summary).toBeFocused();
  await summary.press("Enter");
  page.once("dialog", dialog => { void dialog.dismiss(); throw new Error("定位本节点不应放弃草稿"); });
  await node.click();
  await expect(menu).toBeHidden();
  await expect(page.locator("#session-localAddress")).toHaveValue("192.0.2.85");
});

test("减少动态效果支持键盘、浏览器持久化、跨页同步和系统偏好", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await signIn(page);
  const duration = () => page.locator(".workspace-tabs").evaluate(node => getComputedStyle(node, "::before").transitionDuration);
  const html = page.locator("html");
  const dialog = page.locator("#passwordDialog");
  const toggle = dialog.getByRole("switch", { name: /减少动态效果/ });
  const backdrop = () => dialog.evaluate(node => getComputedStyle(node, "::backdrop").animationName);
  await expect.poll(duration).not.toBe("0s");
  await page.locator("#accountButton").click();
  await expect(dialog.locator("#currentPassword")).not.toBeFocused();
  await expect(dialog.locator(".appearance-pref")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("appearance.png"), animations: "disabled", scale: "css" });
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  await expect(html).toHaveAttribute("data-motion", "reduce");
  await expect.poll(duration).toBe("0s");
  expect(await backdrop()).toBe("none");
  await page.reload();
  await expect(html).toHaveAttribute("data-motion", "reduce");
  await page.locator("#accountButton").click();
  await expect(toggle).toBeChecked();
  const sibling = await page.context().newPage();
  try {
    await sibling.goto("/");
    await sibling.evaluate(() => localStorage.setItem("birdbox-reduce-motion", "system"));
    await expect(toggle).not.toBeChecked();
    await expect.poll(duration).not.toBe("0s");
  } finally {
    await sibling.close();
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(duration).toBe("0s");
  expect(await backdrop()).toBe("none");
  await page.keyboard.press("Escape");
  const before = await html.getAttribute("data-theme");
  await page.locator("#themeToggle").click();
  await expect(html).not.toHaveAttribute("data-theme", before!);
  await page.locator("#sessionWorkspaceTab").press("End");
  await expect(page.locator("#auditWorkspaceTab")).toBeFocused();
  await page.locator("#auditWorkspaceTab").press("Home");
  await expect(page.locator("#sessionWorkspaceTab")).toBeFocused();
});

test("展开查看与复制沿用同一份配置，步骤跳转不丢草稿", async ({ page, isMobile }, info) => {
  await signIn(page);
  await page.locator("#session-localAddress").fill("192.0.2.73");
  const preview = page.locator("#localConfig");
  await expect(preview).toContainText("local 192.0.2.73");
  await expect(preview.locator(".address").first()).toBeVisible();
  const text = await preview.textContent();
  await page.getByRole("button", { name: "展开配置" }).click();
  const dialog = page.getByRole("dialog", { name: "eBGP 草稿预览" });
  await expect(dialog).toBeVisible();
  expect(await dialog.locator("pre").textContent()).toBe(text);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (value: string) => { document.body.dataset.configCopy = value; } },
    });
  });
  await page.screenshot({ path: info.outputPath("config-reader.png"), animations: "disabled", scale: "css" });
  await dialog.getByRole("button", { name: "复制配置" }).click();
  expect(await page.evaluate(() => document.body.dataset.configCopy)).toBe(text);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "展开配置" })).toBeFocused();
  const nav = page.getByRole("navigation", { name: "eBGP 配置步骤" });
  await nav.getByRole("button", { name: /路由策略/ }).click();
  await expect(page.locator("[data-workflow-section=channels]")).toBeFocused();
  await expect(page.locator("#ebgp-ipv4-tab")).toBeInViewport({ ratio: 1 });
  await expect(nav.locator("[aria-current]")).toContainText("路由策略");
  await page.locator("#ebgp-ipv4-tab").press("ArrowRight");
  await expect(page.locator("#ebgp-ipv6-tab")).toBeFocused();
  if (!isMobile) await page.screenshot({ path: info.outputPath("editor.png"), animations: "disabled", scale: "css" });
  await nav.getByRole("button", { name: /预检与应用/ }).click();
  await expect(page.locator("[data-workflow-section=review]")).toBeInViewport();
  await expect(nav.locator("[aria-current]")).toContainText("预检与应用");
  await nav.getByRole("button", { name: /基础连接/ }).click();
  await expect(page.locator("#session-localAddress")).toHaveValue("192.0.2.73");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
