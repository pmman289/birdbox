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
  await expect(page.locator(".auth-top .theme-toggle")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#authError")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#authSubmitButton")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("setup-landscape.png"), animations: "disabled", scale: "css" });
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
  const backdrop = () => dialog.evaluate(node => getComputedStyle(node, "::backdrop").transitionDuration);
  await expect.poll(duration).not.toBe("0s");
  await page.locator("#accountButton").click();
  await expect.poll(backdrop).not.toBe("0s");
  await expect(dialog.locator("#currentPassword")).not.toBeFocused();
  await expect(dialog.locator(".appearance-pref")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("appearance.png"), animations: "disabled", scale: "css" });
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  await expect(html).toHaveAttribute("data-motion", "reduce");
  await expect.poll(duration).toBe("0s");
  expect(await backdrop()).toBe("0s");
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
  expect(await backdrop()).toBe("0s");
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

test("首次用方向键进入 OSPF，取消和接受后焦点都落在所选工作区", async ({ page }) => {
  await signIn(page);
  await page.locator("#sessionWorkspaceTab").press("ArrowRight");
  const ibgp = page.locator("#ibgpWorkspaceTab");
  await expect(ibgp).toBeFocused();
  await page.keyboard.press("ArrowRight");
  const warning = page.locator("#ospfWarningDialog");
  await warning.getByRole("button", { name: "返回" }).click();
  await expect(ibgp).toBeFocused();
  await page.locator("#ospfWorkspaceTab").click();
  await expect(warning).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(ibgp).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await warning.getByRole("button", { name: "我已了解风险，继续" }).click();
  await expect(page.locator("#ospfWorkspaceTab")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#resourceWorkspaceTab")).toBeFocused();
});

test("矮屏步骤条滚出视口时仍跟踪当前配置段落", async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 844, height: 390 } : { width: 1280, height: 500 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "eBGP 配置步骤" });
  await nav.getByRole("button", { name: /路由策略/ }).click();
  await expect(page.locator("#ebgp-ipv4-tab")).toBeInViewport({ ratio: 1 });
  // Wait until the scroll observer has recalculated the active step.
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(nav.locator("[aria-current]")).toContainText("路由策略");
});

test("停用草稿预检后不再展示或复制旧的协议块", async ({ page }) => {
  await signIn(page);
  const config = page.locator("#localConfig");
  await expect(config).toContainText("protocol bgp e2e_peer");
  await page.locator(".session-enabled-row").click();
  await expect(config).toContainText("应用后不会生成协议块");
  await expect(page.locator("#localConfigTab")).toContainText("草稿预览");
  await expect(config).not.toContainText("protocol bgp");
  await expect(page.locator(".config-tools")).toBeHidden();
  await page.locator(".session-enabled-row").click();
  await expect(config).toContainText("protocol bgp e2e_peer");
  await expect(page.locator(".config-tools")).toBeVisible();
});

test("自动预检保留运行态的观测时间和进行中的请求", async ({ page }) => {
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await page.route("**/api/nodes/*/runtime", async route => {
    const original = await route.fetch();
    const snapshot = await original.json();
    start.resolve();
    await finish.promise;
    await route.fulfill({ response: original, json: { ...snapshot, events: [] } });
  });
  await signIn(page);
  const updated = page.locator(".updated-at");
  await expect(updated).toContainText("更新于");
  const before = await updated.textContent();
  await start.promise;
  try {
    await page.route("**/api/sessions/preview", async route => {
      const original = await route.fetch();
      const snapshot = await original.json();
      snapshot.events = [{ timestamp: "2025-12-01T08:00:00Z", level: "info", message: "草稿已预检" }];
      await route.fulfill({ response: original, json: snapshot });
    });
    await page.locator("#session-localAddress").fill("192.0.2.71");
    await expect(page.locator("#localConfig")).toContainText("local 192.0.2.71");
    await expect(updated).toHaveText(before!);
  } finally {
    finish.resolve();
  }
  await expect(updated).not.toHaveText(before!, { timeout: 2500 });
  await page.locator("#eventLogTab").click();
  await expect(page.locator("#eventLog")).toContainText("草稿已预检");
  await expect(page.locator("#session-localAddress")).toHaveValue("192.0.2.71");
});

test("禁用站点存储时首屏跟随系统，主题过渡从按钮位置展开", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "no-preference" });
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() { throw new DOMException("Storage unavailable", "SecurityError"); },
    });
  });
  const release = Promise.withResolvers<void>();
  await page.route("**/migrated/app-root.js*", async route => {
    await release.promise;
    await route.continue();
  });
  const html = page.locator("html");
  try {
    await page.goto("/", { waitUntil: "commit" });
    await expect(page.locator("#appApp")).toBeEmpty();
    await expect(html).toHaveAttribute("data-theme", "dark");
    await expect(html).toHaveCSS("color-scheme", "dark");
  } finally {
    release.resolve();
  }
  const theme = page.locator("#authView [data-theme-toggle]");
  await theme.click();
  await expect(html).toHaveAttribute("data-theme", "light");
  expect(await theme.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const [x, y] = document.documentElement.style.getPropertyValue("--theme-origin").split(" ").map(parseFloat);
    return Math.abs(x! - bounds.left - bounds.width / 2) < 1 && Math.abs(y! - bounds.top - bounds.height / 2) < 1;
  })).toBe(true);
  await theme.press("Enter");
  await expect(html).toHaveAttribute("data-theme", "dark");
});

test("系统强制配色时开关、策略单选、已选择项和链路仍然可识别", async ({ page, isMobile }) => {
  await page.emulateMedia({ forcedColors: "active", colorScheme: isMobile ? "dark" : "light", reducedMotion: "reduce" });
  await signIn(page);
  if (isMobile) await page.locator(".peer-pick").first().click();
  await expect(page.locator(".session-link .outbound")).toHaveCSS("border-top-width", "2px");
  await expect(page.locator("#sessionWorkspaceTab")).not.toHaveCSS("outline-style", "none");
  const enabled = page.locator(".session-enabled-row input");
  const imports = page.locator("#ebgp-ipv4 .channel-policy-disclosure").first();
  await imports.locator("summary").click();
  const policy = imports.locator(".segmented-control input:checked").first();
  const motion = page.locator("#reduceMotion");
  for (const control of [enabled, policy]) {
    await expect(control).toBeVisible();
    await expect(control).toHaveCSS("opacity", "1");
    await expect(control).toBeChecked();
    expect((await control.boundingBox())!.width).toBeGreaterThanOrEqual(16);
  }
  await page.locator("#accountButton").click();
  await expect(motion).toHaveCSS("opacity", "1");
  await expect(motion).not.toBeChecked();
  await motion.press("Space");
  await expect(motion).toBeChecked();
  await expect(motion).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Escape");
  await page.emulateMedia({ forcedColors: "none" });
  await expect(enabled).toHaveCSS("opacity", "0");
  await expect(page.locator(".session-enabled-row i")).toBeVisible();
});

for (const scenario of ["仅 eBGP", "仅 iBGP", "同时异常"]) {
  test("健康菜单定位正确的连接和异常端并保留草稿 · " + scenario, async ({ page }) => {
    const external = scenario !== "仅 iBGP", internal = scenario !== "仅 eBGP";
    let state: DashboardResponse;
    await page.route("**/api/dashboard**", async route => {
      state = await (await route.fetch()).json();
      delete state.healthScope;
      const { inventory } = state;
      const peer = inventory.peers.find(item => item.nodeId === "local")!;
      const saved = inventory.sessions.find(item => item.peerId === peer.id) ?? inventory.sessions[0]!;
      const left = { ...saved, id: "pair_left", nodeId: "local", peerId: "ibgp_a", enabled: true, protocolName: "core_left",
        localPort: 179, sessionType: "ibgp" as const, managedBy: { kind: "ibgp-domain" as const, domainId: "core", adjacencyId: "pair" } };
      const right = { ...left, id: "pair_right", nodeId: "edge", peerId: "ibgp_b", localPort: 1179, protocolName: "core_right" };
      inventory.ibgpDomains = [{ id: "core", name: "Core", asn: 64512,
        members: [{ nodeId: "local", address: "192.0.2.1" }, { nodeId: "edge", address: "192.0.2.22" }],
        adjacencies: [{ id: "pair", leftNodeId: "local", rightNodeId: "edge", enabled: true,
          leftSessionId: left.id, rightSessionId: right.id }], layout: {} }];
      const ext = { ...saved, id: "external_l", nodeId: peer.nodeId, peerId: peer.id, protocolName: "transit_east",
        sessionType: "ebgp" as const, enabled: true, managedBy: undefined };
      inventory.sessions = [ext, left, right];
      const nodeStatuses = ["local", "edge"].map((nodeId, i) => {
        const failed = i === 0 ? external : internal;
        return {
          nodeId, name: i === 0 ? "Router A" : "Router B", reachable: true, bird2: true, version: "2.17", error: null,
          activeSessions: i ? 1 : 2, normalSessions: (i ? 1 : 2) - Number(failed), status: failed ? "warning" as const : "ready" as const,
          abnormalSessionIds: failed ? [i ? right.id : ext.id] : [],
        };
      });
      state.health = { status: "warning", totalNodes: 2, onlineNodes: 2, activeSessions: 3,
        normalSessions: 3 - Number(external) - Number(internal), abnormalSessions: Number(external) + Number(internal), nodeStatuses };
      await route.fulfill({ json: state });
    });
    await page.route("**/api/nodes/*/runtime", route => {
      const nodeId = new URL(route.request().url()).pathname.split("/")[3];
      const protocols = state.inventory.sessions.filter(item => item.nodeId === nodeId).map(item => ({
        name: item.protocolName, configured: true, disabled: false, state: "Active", established: item.id === "pair_left",
        imported: null, exported: null,
      }));
      return route.fulfill({ json: { nodeId, runtime: { nodeId, protocols, reachable: true, bird2: true },
        sessions: state.inventory.sessions, config: "", events: [], inventoryRevision: state.inventoryRevision } });
    });
    await page.route("**/api/ibgp-domains", route => route.fulfill({ json: {
      domains: state.inventory.ibgpDomains, inventory: state.inventory, inventoryRevision: state.inventoryRevision,
    } }));
    await signIn(page);
    const address = page.locator("#session-localAddress");
    await address.fill("192.0.2.85");
    const menu = page.locator("#globalStateTooltip");
    await page.locator("#globalState").click();
    const ext = menu.getByRole("button", { name: /transit_east.*查看 eBGP/ });
    const pair = menu.getByRole("button", { name: /core_right.*查看 iBGP/ });
    await expect(ext).toHaveCount(Number(external));
    await expect(pair).toHaveCount(Number(internal));
    if (external) {
      await ext.click();
      await expect(page.locator(".health-inspection")).toContainText("transit_east");
      await page.keyboard.press("Escape");
      await expect(address).toHaveValue("192.0.2.85");
    }
    if (internal) {
      if (external) await page.locator("#globalState").click();
      await pair.click();
      const modal = page.locator(".health-inspection");
      await expect(modal).toContainText("Core · pair");
      await expect(modal.locator(".origin")).toContainText("core_right");
      await expect(modal).toContainText("已建立");
      await expect(modal).toContainText("导入 未获取");
      await modal.getByRole("button", { name: "定位到此连接" }).click();
      await expect(page.locator("#ibgpName")).toHaveValue("Core");
      await expect(page.locator(".ibgp-side-column:visible input[pattern]").first()).toHaveValue("core_right");
      await page.locator("#sessionWorkspaceTab").click();
      await expect(address).toHaveValue("192.0.2.85");
    }
  });
}


test("只有汇总时按需读取节点和会话，缺失读数不写成零", async ({ page }) => {
  let state: DashboardResponse;
  await page.route("**/api/dashboard**", async route => {
    state = await (await route.fetch()).json();
    delete state.healthScope;
    state.health = { status: "warning", totalNodes: 2, onlineNodes: 2, activeSessions: 1, normalSessions: 0, abnormalSessions: 1 };
    await route.fulfill({ json: state });
  });
  await page.route("**/api/nodes/health*", route => route.fulfill({ json: {
    inventoryRevision: state.inventoryRevision, nodeStatuses: state.inventory.nodes.map((node, index) => ({
      nodeId: node.id, name: node.name, activeSessions: index ? 0 : 1, normalSessions: 0,
      status: index ? "ready" : "warning", reachable: true, bird2: true,
    })),
  } }));
  await page.route("**/api/nodes/*/runtime", route => route.fulfill({ json: {
    inventoryRevision: state.inventoryRevision, runtime: { nodeId: "local", reachable: true, bird2: true, protocols: [] },
  } }));
  await signIn(page);
  await page.locator("#session-localAddress").fill("192.0.2.85");
  await page.locator("#globalState").click();
  const menu = page.locator("#globalStateTooltip");
  await menu.getByRole("button", { name: "展开异常分布", exact: true }).click();
  await menu.getByRole("button", { name: /展开异常分布 · E2E Router/ }).click();
  const panel = page.locator(".health-inspection");
  await panel.getByRole("button", { name: /e2e_peer.*查看 eBGP/ }).click();
  await expect(panel).toContainText("导入 未获取 · 导出 未获取");
  await page.keyboard.press("Escape");
  await expect(page.locator("#session-localAddress")).toHaveValue("192.0.2.85");
});
