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
  await page.route("**/api/dashboard**", async route => {
    const upstream = await route.fetch();
    const data: DashboardResponse = await upstream.json();
    const peer = data.peers[0]!;
    const { id, protocolName } = peer.session!;
    identity = { id, protocolName };
    const protocol = {
      name: protocolName, configured: true, disabled: false, state: "Established", established: true,
      neighbor: peer.address, neighborAs: peer.asn, imported: 21, exported: 3,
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
    await route.fulfill({ response: upstream, json: data });
  });
  await page.route("**/api/nodes/*/runtime", async route => {
    const upstream = await route.fetch();
    const data = await upstream.json();
    data.runtime.protocols = [{
      ...identity, name: identity.protocolName, configured: true, disabled: false,
      state: "Established", established: true, imported: 21, exported: 3,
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
