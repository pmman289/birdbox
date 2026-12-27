import { expect, test, type Page } from "@playwright/test";
import type { DashboardResponse, RouteDetailsResponse } from "../../packages/contracts/src/api";

async function authenticate(page: Page): Promise<void> {
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(登录 Birdbox|设置管理密码)$/);
  await page.locator("#authPassword").fill("playwright-admin-password");
  if (await title.textContent() === "设置管理密码") await page.locator("#authConfirmation").fill("playwright-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#protocolName")).toHaveValue("e2e_peer");
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

async function populated(page: Page, count = 1) {
  let identity: RouteDetailsResponse["session"];
  const requests: string[] = [];
  const channels = { ipv4: { state: "UP", table: "master4", imported: 21, exported: 3, preferred: 21 } };
  await page.route("**/api/dashboard**", async route => {
    const upstream = await route.fetch();
    const data: DashboardResponse = await upstream.json();
    const peer = data.peers[0]!;
    const { id, protocolName } = peer.session!;
    identity = { id, protocolName };
    const protocol = {
      name: protocolName, configured: true, disabled: false, state: "Established", established: true,
      neighbor: peer.address, neighborAs: peer.asn, imported: 21, exported: 3, channels,
    };
    peer.protocol = protocol;
    data.selectedPeer = peer;
    data.runtime.protocols = [protocol];
    for (let n = 1; n < count; n++) {
      data.peers.push({
        ...peer, name: "远端 " + n, address: "192.0.2." + (n + 2), asn: 64500 + n,
        id: "remote_" + n, session: null, protocol: null,
      });
    }
    const requested = new URL(route.request().url()).searchParams.get("peerId");
    const target = data.peers.find(row => row.id === requested);
    if (target) {
      data.selectedPeer = target;
      data.selection.peerId = target.id;
    }
    await route.fulfill({ response: upstream, json: data });
  });
  await page.route("**/api/nodes/*/runtime", async route => {
    const upstream = await route.fetch();
    const data = await upstream.json();
    data.runtime.protocols = [{
      ...identity, name: identity.protocolName, configured: true, disabled: false,
      state: "Established", established: true, imported: 21, exported: 3, channels,
    }];
    await route.fulfill({ response: upstream, json: data });
  });
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/sessions/*/routes?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    const direction = params.get("direction");
    const page = Number(params.get("page"));
    requests.push(direction + "-" + page);
    if (direction === "export") await gate.promise;
    const prefix = direction === "export" ? "192.0.2.0/24" : page === 1 ? "203.0.113.0/24" : "198.51.100.0/24";
    await route.fulfill({ json: {
      session: identity, family: "ipv4", direction, table: "master4", limit: 200, page, pageSize: 200,
      routes: [{ prefix, summary: "via 192.0.2.2", details: "BGP.local_pref: 100" }], truncated: page === 1,
    } });
  });
  await authenticate(page);
  return { gate, requests };
}

test("路由详情快速切换后保留当前页，刷新时重新查询，不复用上次窗口的数据", async ({ page }) => {
  const { requests, gate } = await populated(page);
  await page.locator(".ebgp-peer-row-actions").getByText("路由", { exact: true }).click();
  const dialog = page.locator("#routeDetailsApp dialog");
  const current = dialog.locator(".route-entry-prefix");
  await expect(current).toHaveText("203.0.113.0/24");
  await dialog.getByRole("button", { name: "导出", exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  await dialog.getByRole("button", { name: "导入", exact: true }).click();
  gate.resolve();
  await expect(current).toHaveText("203.0.113.0/24");
  await expect(dialog.getByRole("button", { name: "下一页" })).toBeEnabled();
  await dialog.getByRole("button", { name: "下一页" }).click();
  await expect(current).toHaveText("198.51.100.0/24");
  await dialog.getByRole("button", { name: "上一页" }).click();
  await expect(current).toHaveText("203.0.113.0/24");
  expect(requests).toEqual(["import-1", "export-1", "import-2"]);
  await dialog.getByRole("button", { name: "刷新路由" }).click();
  await expect.poll(() => requests.length).toBe(4);
  await dialog.getByRole("searchbox").fill("local_pref");
  await expect(current).toHaveCount(1);
  await dialog.getByRole("searchbox").fill("no_such_attribute");
  await expect(dialog).toContainText("当前页没有匹配的路由");
  await dialog.getByRole("button", { name: "关闭路由详情" }).click();
  await page.locator(".ebgp-peer-row-actions").getByText("路由", { exact: true }).click();
  await expect(current).toHaveText("203.0.113.0/24");
  expect(requests).toHaveLength(5);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("查询路径在输入变化时清除旧结果并取消上一地址请求", async ({ page }) => {
  await authenticate(page);
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/nodes/*/route-path?**", async route => {
    const target = new URL(route.request().url()).searchParams.get("target");
    if (target === "192.0.2.1") await gate.promise;
    await route.fulfill({ json: {
      target, reachable: true, node: { id: "local", name: "E2E Router" }, family: "ipv4", table: "master4", truncated: false,
      routes: [{ prefix: target + "/32", summary: "direct", details: "test", nextHops: [] }],
    } });
  });
  await page.locator("#dashboardRuntimeApp").getByRole("button", { name: "查询路径" }).click();
  const dialog = page.locator("#routePathApp dialog");
  const target = dialog.locator("input");
  await expect(target).toBeFocused();
  await target.fill("192.0.2.1");
  await target.press("Enter");
  await expect(dialog).toContainText("正在读取节点路由表");
  await target.fill("192.0.2.3");
  await target.press("Enter");
  await expect(dialog.locator(".route-entry-prefix")).toHaveText("192.0.2.3/32");
  gate.resolve();
  await target.fill("192.0.2.4");
  await expect(dialog.locator(".route-entry-prefix")).toHaveCount(0);
  await expect(dialog).toContainText("尚未查询");
});

test("较多远端分页后可定位当前项，键盘焦点与检索同步", async ({ page }) => {
  await populated(page, 121);
  const list = page.locator(".ebgp-peer-list");
  const rows = list.locator(".peer-pick");
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toHaveAttribute("aria-pressed", "true");
  await rows.first().press("ArrowUp");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toBeFocused();
  await expect(page.locator(".peer-pagination")).toContainText("第 7 / 7 页");
  await page.getByRole("button", { name: "定位当前", exact: true }).click();
  await expect(rows.first()).toHaveAttribute("aria-pressed", "true");
  await expect(rows.first()).toBeFocused();
  await page.locator("#ebgpPeerSearch").fill("AS64618 远端");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("远端 118");
  const target = page.locator(".session-section .session-target");
  await expect(target).toContainText("e2e_peer");
  await expect(target).not.toContainText("远端 118");
  await page.getByRole("button", { name: "定位正在编辑的 Peer" }).click();
  await expect(rows.first()).toBeFocused();
  await expect(page.locator("#ebgpPeerSearch")).toHaveValue("");
  await page.locator("#ebgpPeerSearch").fill("AS64618 远端");
  await page.getByRole("button", { name: "清除筛选" }).click();
  await page.locator("#ebgpSort").selectOption("asn");
  await expect(rows.first()).toContainText("AS64501");
  await page.getByRole("button", { name: "下一页 Peer" }).click();
  await expect(page.locator(".peer-pagination")).toContainText("第 2 / 7 页");
  await expect(rows.first()).toBeFocused();
  await expect(rows.first()).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("Peer 拓扑按需显示，键盘可跨页，取消放弃草稿后保留筛选与所选会话", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 690 });
  await populated(page, 24);
  const trigger = page.getByRole("button", { name: "Peer 拓扑", exact: true });
  const graph = page.getByRole("dialog", { name: "Peer 拓扑" });
  await expect(page.locator(".map-peer")).toHaveCount(0);
  await page.locator("#session-localAddress").fill("192.0.2.17");
  await trigger.click();
  const cards = graph.locator(".map-peer");
  await expect(cards).toHaveCount(6);
  await expect(graph.locator('[aria-current="true"]')).toBeInViewport();
  const previous = await cards.first().textContent();
  await cards.last().press("ArrowDown");
  await expect(cards.first()).toBeFocused();
  await expect(cards.first()).not.toHaveText(previous!);
  await cards.first().press("ArrowUp");
  await expect(cards.last()).toBeFocused();
  await expect(cards.first()).toHaveText(previous!);
  const search = graph.getByRole("searchbox");
  await search.fill("AS64507 192.0.2.9");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("远端 7");
  let prompted = false;
  page.once("dialog", async confirm => { prompted = true; await confirm.dismiss(); });
  await cards.click();
  expect(prompted).toBe(true);
  await expect(graph).toBeVisible();
  await expect(search).toHaveValue("AS64507 192.0.2.9");
  await graph.getByRole("button", { name: "只看待关注" }).click();
  await expect(graph).toContainText("没有匹配的 Peer");
  await graph.getByRole("button", { name: "清除筛选" }).click();
  await search.fill("e2e_peer");
  await expect(cards).toHaveCount(1);
  await cards.click();
  await expect(graph).toBeHidden();
  await expect(page.locator(".map-peer")).toHaveCount(0);
  await expect(page.locator("#session-localAddress")).toHaveValue("192.0.2.17");
  if (isMobile) await expect(page.locator(".ebgp-peer-detail-panel")).toBeInViewport();
});

test("失去当前节点的运行态时暂停已建立连线，拓扑和详情都标明上次状态", async ({ page, isMobile }) => {
  await populated(page, 2);
  if (isMobile) await page.locator(".peer-pick").first().click();
  const link = page.locator(".session-link");
  const animation = () => link.locator(".outbound").evaluate(node => getComputedStyle(node, "::before").animationName);
  await expect(link).toHaveClass(/established/);
  await expect.poll(animation).not.toBe("none");
  const channel = page.locator(".channel-state").first();
  await expect(channel).toHaveClass(/\bup\b/);
  let blocked = true;
  await page.route("**/api/nodes/*/runtime", route => blocked
    ? route.fulfill({ status: 503, json: { error: "运行态暂时不可用" } }) : route.fallback());
  await page.getByRole("button", { name: "Peer 拓扑", exact: true }).click();
  const graph = page.getByRole("dialog", { name: "Peer 拓扑" });
  await expect(graph.locator(".map-warning")).toContainText("节点状态待刷新");
  await expect(graph.locator(".map-wires .established path")).toHaveCSS("animation-name", "none");
  await expect(link).not.toHaveClass(/established/);
  await expect(page.locator(".ebgp-detail-head")).toContainText("上次状态 · Established");
  await expect(channel).toHaveText("UP");
  await expect(channel).not.toHaveClass(/\bup\b/);
  expect(await animation()).toBe("none");
  blocked = false;
  await expect(graph.locator(".map-warning")).toHaveCount(0, { timeout: 16_000 });
  await expect(link).toHaveClass(/established/);
  await expect(channel).toHaveClass(/\bup\b/);
  await page.keyboard.press("Escape");
  await expect.poll(animation).not.toBe("none");
});

test("从拓扑切换 Peer 失败时弹窗内保留检索结果并允许重试", async ({ page }) => {
  await populated(page, 3);
  await page.getByRole("button", { name: "Peer 拓扑", exact: true }).click();
  const graph = page.getByRole("dialog", { name: "Peer 拓扑" });
  await graph.getByRole("searchbox").fill("AS64501");
  const target = graph.locator(".map-peer");
  await expect(target).toHaveCount(1);
  await page.route("**/api/dashboard**", route =>
    route.fulfill({ status: 503, json: { error: "暂时无法读取邻居信息" } }), { times: 1 });
  await target.click();
  await expect(graph.getByRole("alert")).toContainText("暂时无法读取邻居信息");
  await expect(graph.getByRole("searchbox")).toHaveValue("AS64501");
  await target.click();
  await expect(graph).toBeHidden();
  await expect(page.locator(".ebgp-detail-head")).toContainText("远端 1");
});

test("路径查询区分输入、无匹配、丢弃和读取失败", async ({ page }) => {
  await authenticate(page);
  let reads = 0;
  await page.route("**/api/nodes/*/route-path?**", async route => {
    const target = new URL(route.request().url()).searchParams.get("target");
    reads++;
    const empty = target === "192.0.2.1";
    if (target === "192.0.2.4") return route.fulfill({ json: {
      target, reachable: false, status: "unparsed", node: { id: "local", name: "E2E Router" },
      family: "ipv4", table: "master4", error: "未能解析节点返回的路由内容", routes: [], truncated: false,
    } });
    if (target === "192.0.2.3") return route.fulfill({ status: 502, json: { error: "路由查询超时" } });
    await route.fulfill({ json: {
      target, reachable: !empty, status: empty ? "no_match" : "found", node: { id: "local", name: "E2E Router" },
      family: "ipv4", table: "master4", checkedAt: new Date().toISOString(), truncated: false,
      routes: empty ? [] : [{ prefix: "192.0.2.0/24", summary: "blackhole [east_origin 12:00] * (200)", details: "Type: static univ", nextHops: [] }],
    } });
  });
  await page.locator("#dashboardRuntimeApp").getByRole("button", { name: "查询路径" }).click();
  const dialog = page.locator("#routePathApp dialog"), input = dialog.locator("input");
  await input.fill("999.0.0.1");
  await expect(dialog).toContainText("地址无效");
  await expect(dialog.getByText("重试")).toHaveCount(0);
  expect(reads).toBe(0);
  await input.fill("192.0.2.1"); await input.press("Enter");
  await expect(dialog).toContainText("无匹配路由");
  await expect(dialog).not.toContainText("尚未查询");
  await expect(dialog.getByText("重试")).toHaveCount(0);
  await input.fill("192.0.2.2"); await input.press("Enter");
  await expect(dialog).toContainText("命中丢弃路由");
  await expect(dialog).toContainText("来源协议 east_origin");
  await expect(dialog).not.toContainText("未解析到下一跳");
  await input.fill("192.0.2.3"); await input.press("Enter");
  await expect(dialog.getByRole("button", { name: "重试" })).toBeVisible();
  await input.fill("192.0.2.4"); await input.press("Enter");
  await expect(dialog).toContainText("无法解析");
  await expect(dialog).not.toContainText("无匹配路由");
  await expect(dialog.getByRole("button", { name: "重试" })).toHaveCount(0);
});

test("导出空态允许单独核对当前地址族的本地表和导出结果", async ({ page }) => {
  const { gate } = await populated(page);
  gate.resolve();
  const snapshot = await page.evaluate(async () => (await fetch("/api/dashboard")).json());
  const { id, protocolName } = snapshot.peers[0].session;
  const reads: string[] = [];
  await page.route("**/api/sessions/*/routes?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    const direction = params.get("direction"), target = params.get("target"), view = params.get("view");
    if (target) reads.push(view + "-" + target);
    await route.fulfill({ json: {
      session: { id, protocolName }, family: "ipv4", direction, table: "master4", limit: 200, page: 1, pageSize: 200,
      lookup: target ? { view, target, checkedAt: new Date().toISOString(), inventoryRevision: snapshot.inventoryRevision } : undefined,
      routes: view === "table" ? [{ prefix: "192.0.2.0/24", summary: "blackhole [local_origin 12:00] * (200)", details: "" }] : [],
      truncated: false,
    } });
  });
  await page.locator(".ebgp-peer-row-actions").getByText("路由", { exact: true }).click();
  const dialog = page.locator("#routeDetailsApp dialog");
  await dialog.getByRole("button", { name: "导出", exact: true }).click();
  await dialog.getByLabel("排查目标 IP 或 CIDR").fill("192.0.2.0/24");
  await dialog.getByRole("button", { name: "排查导出" }).click();
  await expect(dialog).toContainText("包含目标前缀");
  await expect(dialog).toContainText("来源 local_origin");
  await expect(dialog).toContainText("已保存导出策略");
  await expect(dialog).toContainText("本次目标查询未匹配");
  expect(reads.sort()).toEqual(["protocol-192.0.2.0", "table-192.0.2.0"]);
  await page.route("**/api/sessions/*/routes?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("direction") === "export" && params.get("view") !== "table") {
      return route.fulfill({ status: 502, json: { error: "暂时无法读取导出明细" } });
    }
    await route.fallback();
  });
  await dialog.getByRole("button", { name: "刷新路由" }).click();
  await expect(dialog).toContainText("暂时无法读取导出明细");
  const panel = dialog.getByRole("region", { name: "导出排查" });
  await expect(panel.getByLabel("排查目标 IP 或 CIDR")).toBeInViewport();
  await panel.getByLabel("排查目标 IP 或 CIDR").fill("192.0.2.0/24");
  await panel.getByRole("button", { name: "排查导出" }).click();
  await expect(panel.getByRole("status")).toContainText("证据不完整，策略结果未知");
  await expect(panel).toContainText("来源 local_origin");
  await expect(panel).not.toContainText("本次目标查询未匹配");
  await expect(panel.getByRole("button", { name: "重试排查" })).toBeEnabled();
});
