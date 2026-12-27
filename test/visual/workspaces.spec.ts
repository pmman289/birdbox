import { expect, test, type Locator } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

test("登录、六个工作区和运行详情在当前屏宽内可访问", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400) errors.push(response.status() + " " + new URL(response.url()).pathname);
  });
  const captures = new Map<string, Buffer>();
  async function capture(name: string, target?: Locator, manual = true) {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    });
    const size = await page.evaluate(() => ({
      width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
    }));
    expect.soft(size.content, name + " viewport width").toBeLessThanOrEqual(size.width + 1);
    if (target) {
      const box = await target.boundingBox();
      expect.soft(box, name + " visible dialog").not.toBeNull();
      if (box) {
        expect.soft(box.x).toBeGreaterThanOrEqual(-1);
        expect.soft(box.x + box.width).toBeLessThanOrEqual(size.width + 1);
      }
    } else {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    }
    const options = { path: info.outputPath(name + ".png"), animations: "disabled" as const, caret: "hide" as const };
    const image = target ? await target.screenshot(options) : await page.screenshot({ ...options, fullPage: name.startsWith("bird-") });
    if (manual) captures.set(name, image);
  }
  await page.goto("/");
  await expect(page.locator("#authTitle")).toHaveText("登录 Birdbox");
  await expect(page.locator("#authSubmitButton")).toBeInViewport({ ratio: 1 });
  await capture("sign-in");
  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
  await expect(page.locator(".protocol-row").first()).toBeVisible();
  await expect(page.getByTestId("session-draft-state")).toHaveText("已保存配置");
  const health = page.locator("#globalState");
  if ((page.viewportSize()?.width ?? 0) <= 700 && await health.evaluate(node => node.matches(".warning,.error"))) {
    await expect(health.locator(".health-alert-icon path")).toBeVisible();
  }
  // A broad :first-child rule once hid the path inside the settings SVG
  // while leaving its clickable button and even the SVG itself in place.
  for (const selector of ["#accountButton svg:last-child path", "#logoutButton svg path", "#refreshButton svg path"]) {
    await expect(page.locator(selector)).toBeVisible();
  }
  await capture("ebgp-overview");
  await health.click();
  const menu = page.getByRole("region", { name: "节点状态详情" });
  await expect(menu.locator(".state-nodes button:not(.state-issue)")).toHaveCount(3);
  await expect(menu.getByRole("button", { name: "demo_ebgp_1 查看 eBGP 会话" })).toBeVisible();
  await capture("node-health", menu, false);
  await health.press("Escape");
  const graph = page.getByRole("dialog", { name: "Peer 拓扑" });
  await page.getByRole("button", { name: "Peer 拓扑", exact: true }).click();
  await expect(graph.locator(".map-peer")).toHaveCount(2);
  await capture("ebgp-topology", graph);
  await expect(graph.locator(".map-peer").last()).toBeInViewport();
  await graph.getByRole("button", { name: "关闭 Peer 拓扑" }).click();
  if ((page.viewportSize()?.width ?? 0) > 1080) {
    await capture("ebgp-editor", page.locator(".session-workspace-grid"));
  }
  if ((page.viewportSize()?.width ?? 0) < 800) {
    await page.locator(".peer-pick").first().click();
    await expect(page.locator(".ebgp-peer-detail-panel")).toBeVisible();
    await capture("ebgp-detail");
    await page.getByRole("button", { name: "返回 Peer 列表" }).click();
  }
  await page.locator("#accountButton").click();
  const settings = page.getByRole("dialog", { name: "账户设置" });
  await expect(settings.locator(".account-session-title").first()).toBeVisible();
  await expect(settings.locator(".appearance-pref")).toBeInViewport();
  await capture("account", settings, false);
  await settings.getByRole("button", { name: "返回控制台" }).click();

  await page.locator("#resourceWorkspaceTab").click();
  await expect(page.locator("#resource-nodes tbody tr")).toHaveCount(3);
  await capture("resource-management");
  await page.locator("#resourceDirectsTab").click();
  await expect(page.locator("#resource-directs tbody tr").first()).toBeVisible();
  await capture("resource-direct-kernel");
  const status = page.locator("#resource-directs .resource-state").first();
  await expect(status).toBeVisible();
  const readable = await status.evaluate(node => {
    // Only scroll the page vertically. Scrolling the table horizontally would
    // mask the overlap between the status and the pinned actions column.
    const y = scrollY;
    const box = node.getBoundingClientRect();
    window.scrollTo({ top: y + box.top - innerHeight / 2, behavior: "instant" });
    const rect = node.getBoundingClientRect();
    const visible = rect.left >= 0 && rect.right <= innerWidth
      && node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    window.scrollTo({ top: y, behavior: "instant" });
    return visible;
  });
  expect.soft(readable, "状态应完整显示且不能被固定操作列遮挡").toBe(true);
  await page.locator("#ibgpWorkspaceTab").click();
  await expect(page.locator(".ibgp-canvas .ibgp-node").first()).toBeVisible();
  await expect(page.locator("#ibgpName")).not.toHaveValue("");
  // A wide screen can still have a narrow inspector next to the topology.
  const grid = page.locator(".ibgp-form-grid").first();
  await expect(grid).toBeVisible();
  const { width, columns } = await grid.evaluate(element => ({
    width: element.getBoundingClientRect().width,
    columns: getComputedStyle(element).gridTemplateColumns.split(" ").length,
  }));
  if (width <= 484) expect(columns, "窄栏内的 iBGP 连接字段应单列排列").toBe(1);
  await capture("ibgp-domain");

  await page.locator("#ospfWorkspaceTab").click();
  if (await page.locator("#ospfWarningDialog").isVisible()) {
    await page.getByRole("button", { name: "我已了解风险，继续" }).click();
  }
  const router = page.locator(".ospf-topology-node").filter({ hasText: "Core Router A" });
  await router.click();
  const neighbors = page.locator(".ospf-inspector-runtime-summary .runtime-summary-card").first();
  await expect(neighbors.locator("strong")).toHaveText(/^\d+$/);
  await capture("ospf-domain");
  const collisions = await page.locator(".ospf-link-label rect").evaluateAll(items => {
    const rects = items.map(item => item.getBoundingClientRect());
    return rects.flatMap((left, i) => rects.slice(i + 1).filter(right =>
      Math.min(left.right, right.right) - Math.max(left.left, right.left) > 1
      && Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top) > 1));
  });
  expect.soft(collisions, "平行链路的 Cost 标签应可辨认").toHaveLength(0);
  await expect(page.locator(".ospf-link-label").filter({ hasText: /×2/ }).first()).toBeVisible();
  await neighbors.click();
  await expect(page.locator("#ospfRuntimeDialogTitle")).toBeVisible();
  await capture("ospf-runtime-details", page.locator(".ospf-runtime-dialog"));
  const cells = page.locator(".ospf-runtime-table tbody td");
  await expect(cells.first()).toBeVisible();
  const clipped = await cells.evaluateAll(items => items.filter(item => item.scrollWidth > item.clientWidth + 1)
    .map(item => item.textContent));
  expect.soft(clipped, "OSPF 邻居表应完整显示 IPv6 地址和状态").toEqual([]);
  await page.getByRole("button", { name: "关闭 OSPF 运行详情" }).click();
  await page.locator("#birdWorkspaceTab").click();
  const operations = page.locator("#birdWorkspace");
  await expect(operations.locator(".bo-daemon")).toContainText("运行中");
  await expect(operations.locator(".bo-protocol-list")).toContainText("demo_ebgp_0");
  await capture("bird-operations");
  await operations.locator(".bo-row").filter({ hasText: "demo_ebgp_0" }).first().click();
  await operations.getByRole("button", { name: "停用协议", exact: true }).click();
  const control = page.getByRole("dialog", { name: "停用协议" });
  await expect(control.getByRole("button", { name: "确认停用协议" })).toBeEnabled();
  await capture("bird-review", control, false);
  await control.getByRole("button", { name: "取消", exact: true }).click();
  await operations.getByRole("button", { name: "排查路由导出" }).click();
  await operations.getByLabel("精确前缀").fill("198.51.100.0/24");
  await operations.getByRole("button", { name: "开始排查" }).click();
  await expect(operations.locator(".bo-trace")).toContainText("导出过滤器拒绝了匹配路径");
  await capture("bird-export", undefined, false);
  await operations.getByRole("button", { name: "服务与日志", exact: true }).click();
  const service = operations.locator(".bo-service");
  await expect(service).toContainText("bird.service");
  await service.locator("summary").filter({ hasText: "直接关闭 BIRD 进程" }).click();
  await expect(service.getByRole("button", { name: "关闭进程", exact: true })).toBeEnabled();
  await expect(service.getByRole("button", { name: "优雅关闭", exact: true })).toBeEnabled();
  await capture("bird-service", undefined, false);

  await page.locator("#auditWorkspaceTab").click();
  await expect(page.locator(".audit-row").first()).toBeVisible();
  await capture("audit-log");
  await page.locator("#logoutButton").click();
  await expect(page.locator("#authTitle")).toBeVisible();
  expect(errors).toEqual([]);

  // Never update the manual from a partially checked run or a live URL.
  if (process.env.BIRDBOX_WRITE_DOC_IMAGES === "1" && info.project.name === "manual" && !info.errors.length) {
    const directory = resolve("docs/images");
    await mkdir(directory, { recursive: true });
    for (const [name, png] of captures) await writeFile(resolve(directory, name + ".png"), png);
  }
});
