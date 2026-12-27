import { expect, test } from "@playwright/test";

test.use({ reducedMotion: "no-preference" });

test("登录与链路动效正常播放，工作区样式加载失败后可重试", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const started = new Set<string>();
    document.addEventListener("animationstart", event => {
      started.add(event.animationName);
      document.documentElement.dataset.played = [...started].join(" ");
    });
    document.addEventListener("transitionrun", event => {
      const dialog = event.target;
      if (event.propertyName === "opacity" && dialog instanceof HTMLDialogElement &&
          dialog.open && dialog.hasAttribute("data-closing")) {
        document.documentElement.dataset.exiting = dialog.getAttribute("aria-labelledby") ?? "";
      }
    });
  });
  const styles: string[] = [];
  page.on("request", request => {
    if (request.resourceType() === "stylesheet") styles.push(new URL(request.url()).pathname);
  });
  await page.goto("/");
  const html = page.locator("html");
  await expect(page.locator("#authTitle")).toHaveText("登录 Birdbox");
  await expect(html).toHaveAttribute("data-played", /auth-enter/);
  expect(styles.some(path => path.includes("/chunks/"))).toBe(false);

  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator(".peer-pick").first()).toBeVisible();
  if ((page.viewportSize()?.width ?? 0) < 800) await page.locator(".peer-pick").first().click();
  const wire = page.locator(".session-link.established .outbound");
  await expect(wire).toBeVisible();
  await expect(html).toHaveAttribute("data-played", /signal/);
  await page.getByRole("button", { name: "Peer 拓扑", exact: true }).click();
  await expect(html).toHaveAttribute("data-played", /map-item/);
  const topology = page.locator("dialog.peer-topology");
  await expect(topology).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");
  await expect(html).toHaveAttribute("data-exiting", "peerMapTitle");
  await expect(topology).toBeHidden();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => wire.evaluate(link => getComputedStyle(link, "::before").animationName)).toBe("none");
  await expect(page.locator(".ebgp-detail-head")).toContainText("Established");

  const css = /\/chunks\/ResourceWorkspace-[\w-]+\.css$/;
  expect(styles.some(path => css.test(path))).toBe(false);
  await page.route(css, route => route.abort("failed"), { times: 2 });
  await page.locator("#resourceWorkspaceTab").click();
  const workspace = page.locator("#resourceWorkspace");
  await expect(workspace.getByRole("alert")).toContainText("无法加载资源管理");
  await expect(workspace.locator("#resourceTypes")).toHaveCount(0);
  await workspace.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => styles.filter(path => css.test(path)).length).toBe(2);
  await expect(workspace.getByRole("alert")).toContainText("无法加载资源管理");
  // A missing stylesheet must not prevent unrelated views from loading.
  await page.locator("#auditWorkspaceTab").click();
  await expect(page.locator(".audit-row").first()).toBeVisible();
  await page.locator("#resourceWorkspaceTab").click();

  const release = Promise.withResolvers<void>();
  await page.route(css, async route => {
    await release.promise;
    await route.continue();
  });
  try {
    await workspace.getByRole("button", { name: "重试" }).click();
    await expect(workspace.locator(".view-pending")).toBeVisible();
    await expect.poll(() => styles.filter(path => css.test(path)).length).toBe(3);
    await expect(workspace.locator("#resourceTypes")).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(workspace.locator("#resourceTypes")).toHaveCSS("display", "flex");
  await expect(page.locator("#resource-nodes tbody tr")).toHaveCount(3);
  expect(styles.filter(path => path.endsWith("/console.css"))).toHaveLength(1);
  await page.locator("#logoutButton").click();
  await expect(page.locator("#authTitle")).toBeVisible();
  expect(errors).toEqual([]);
});

test("登录后控制台样式下载失败可原地恢复，无需再次登录", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const css = /\/chunks\/ConsoleShell-[\w-]+\.css$/;
  let attempts = 0;
  let logins = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/auth/login") logins++;
  });
  await page.route(css, route => ++attempts === 1 ? route.abort("failed") : route.continue());
  await page.goto("/");
  await page.locator("#authPassword").fill("demo-admin-password");
  expect(attempts).toBe(0);
  await page.locator("#authSubmitButton").click();

  const alert = page.getByRole("alert").filter({ hasText: "无法加载控制台" });
  await expect(alert).toBeVisible();
  await expect(alert).toHaveCSS("display", "flex");
  await expect(page.locator("#appMain")).toHaveCount(0);
  const retry = alert.getByRole("button", { name: "重试" });
  await expect(retry).toBeInViewport();
  await retry.click();
  await expect(page.locator(".peer-pick").first()).toBeVisible();
  await expect(page.locator(".session-workspace-grid")).toHaveCSS("display", "grid");
  expect(attempts).toBe(2);
  expect(logins).toBe(1);
  await page.locator("#logoutButton").click();
  await expect(page.locator("#authSubmitButton")).toBeInViewport();
  expect(errors).toEqual([]);
});
