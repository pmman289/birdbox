import { expect, test } from "@playwright/test";
import type { DashboardResponse } from "../../packages/contracts/src/api";

test("长 IPv6 地址与大路由计数在 Peer 列表、详情和拓扑内保持可读", async ({ page }) => {
  const remote = "2001:0db8:abcd:0123:4567:89ab:cdef:0001";
  const local = "2001:db8::feed:1";
  await page.route("**/api/dashboard**", async route => {
    const response = await route.fetch();
    const data: DashboardResponse = await response.json();
    const peer = data.peers.find(row => row.id === data.selection.peerId);
    if (!peer?.protocol?.channels || !peer.session || !data.node) throw new Error("需要带运行通道的演示 Peer");
    data.node.name = "HongKong-PoP01-MultiSegmentIPv6ExchangeTransitEdge01";
    peer.address = remote;
    peer.asn = 4_294_967_294;
    peer.session.localAsn = 4_294_967_293;
    peer.session.localAddress = local;
    for (const [family, channel] of Object.entries(peer.protocol.channels)) {
      channel.imported = family === "ipv4" ? 1_088_922 : 4_294_967_294;
      channel.exported = family === "ipv4" ? 1_058_215 : 4_294_967_293;
    }
    data.selectedPeer = peer;
    await route.fulfill({ response, json: data });
  });
  await page.goto("/");
  await page.locator("#authPassword").fill("demo-admin-password");
  await page.locator("#authSubmitButton").click();
  const row = page.locator(".peer-pick").first();
  await expect(row.locator("code")).toHaveText(remote);
  if ((page.viewportSize()?.width ?? 0) < 800) await row.click();
  await expect(page.locator(".endpoint.remote strong")).toHaveText(remote);
  await expect(page.locator(".endpoint.local code")).toHaveText(local);
  const counts = page.locator(".channel-count");
  await expect(counts).toHaveText(["1,088,922", "1,058,215", "4,294,967,294", "4,294,967,293"]);
  // A wrapping number can fit the cell perfectly and still be misread as two values.
  const broken = await counts.evaluateAll(values => values.filter(value => {
    const range = document.createRange();
    range.selectNodeContents(value);
    const cell = value.closest("td")!.getBoundingClientRect();
    const text = range.getBoundingClientRect();
    return range.getClientRects().length !== 1 || text.left < cell.left - 1 || text.right > cell.right + 1;
  }).map(value => value.textContent));
  expect(broken).toEqual([]);
  await page.getByRole("button", { name: "Peer 拓扑", exact: true }).click();
  await expect(page.locator('.map-peer[aria-current="true"] code')).toContainText(remote);
  const overflow = await page.locator("html, .ebgp-peer-row-meta, .endpoint, .channel-stats, .map-hub, .map-peer")
    .evaluateAll(nodes => nodes.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.className || el.tagName));
  expect(overflow).toEqual([]);
  await page.keyboard.press("Escape");
  await page.locator("#logoutButton").click();
  await expect(page.locator("#authTitle")).toBeVisible();
});
