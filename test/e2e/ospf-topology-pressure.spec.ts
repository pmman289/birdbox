import { expect, test, type Page, type TestInfo } from "@playwright/test";
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });

// Long-running topology pressure harness.  It authenticates once and keeps a
// single browser session alive so the auth rate limiter cannot mask rendering
// results.  The API responses are deterministic fixtures; this test measures
// DOM/layout interaction and browser stability rather than network latency.
const nodes = Array.from({ length: 20 }, (_, i) => ({
  id: `pressure_${i + 1}`,
  kind: "managed-node",
  name: `Pressure Router ${String(i + 1).padStart(2, "0")}`,
  transport: "agent",
  sshHost: null,
  sshPort: null,
  sshUser: null,
  sshIdentity: "default",
  deploymentMode: "include",
  mainConfigPath: "/etc/bird/bird.conf",
  generatedConfigPath: "/var/lib/birdbox/generated.conf",
  socketPath: "/run/bird/bird.ctl",
  routerId: `192.0.2.${i + 1}`,
  igpAddress: null,
  listenPort: 179,
}));
const links = Array.from({ length: 100 }, (_, i) => {
  const from = i % nodes.length;
  const to = (from + 1 + Math.floor(i / nodes.length)) % nodes.length;
  return {
    id: `pressure_link_${i + 1}`,
    fromNodeId: nodes[from]!.id,
    toNodeId: nodes[to]!.id,
    area: "0.0.0.0",
    localInterface: `pressure${from}_${i}`,
    remoteInterface: `pressure${to}_${i}`,
    cost: 10 + (i % 5),
    hello: 10,
    dead: 40,
    passive: false,
    authentication: "none",
    options: { type: "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [] },
  };
});
const policy = (formAction: "all" | "none") => ({
  mode: "form", formAction, steps: [{ type: "form" }], filterId: null, inlineFilterSource: null,
});
const nodeConfigs = nodes.map((node) => ({
  nodeId: node.id,
  enabled: true,
  versions: ["ospfv2", "ospfv3"],
  routerId: node.routerId,
  importPolicies: { ospfv2: policy("all"), ospfv3: policy("all") },
  exportPolicies: { ospfv2: policy("none"), ospfv3: policy("none") },
  exportDefineIds: { ospfv2: null, ospfv3: null },
  bfd: false,
  gracefulRestart: true,
  redistributeStatic: false,
  protocolOptions: { gracefulRestartMode: "aware" },
  areaOptions: { "0.0.0.0": {} },
  virtualLinks: [],
}));
const layout = Object.fromEntries(nodes.map((node, i) => [node.id, { x: 450 + (i % 5) * 300, y: 350 + Math.floor(i / 5) * 250, locked: false }]));
const domain = { id: "ospf_pressure", name: "OSPF Topology Pressure", nodeConfigs, links, layout };
const inventory = { version: 28, nodes, peers: [], defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [], ibgpDomains: [], ospfDomains: [domain], ospfLayout: {} };
const dashboard = {
  inventory,
  selection: { nodeId: nodes[0]!.id, peerId: null },
  node: nodes[0], peers: [], cidrDefines: { ipv4: [], ipv6: [] }, defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], selectedPeer: null,
  runtime: { nodeId: nodes[0]!.id, reachable: true, bird2: true, version: "2.19.2", protocols: [], error: null },
  health: { status: "ready", totalNodes: nodes.length, onlineNodes: nodes.length, activeSessions: 0, normalSessions: 0, abnormalSessions: 0, nodeStatuses: nodes.map((node) => ({ nodeId: node.id, name: node.name, status: "ready", reachable: true, bird2: true, version: "2.19.2", error: null, activeSessions: 0, normalSessions: 0 })) },
  established: false, config: "", events: [],
};

// This is an intentionally long soak test. Keep it out of the normal release
// gate. The shorter variant keeps geometry and interaction checks in CI.
test.use({ trace: "off" });

test("OSPF 大型拓扑反复缩放和平移后保持布局", async ({ page }, testInfo) => {
  await exerciseTopology(page, testInfo, 6);
});

test("OSPF 拓扑单会话一小时压力循环", async ({ page }, testInfo) => {
  test.skip(process.env.BIRDBOX_RUN_LONG_E2E !== "1", "一小时压力测试仅在显式设置 BIRDBOX_RUN_LONG_E2E=1 时运行");
  test.setTimeout(4_000_000);
  await exerciseTopology(page, testInfo, 360, 10_000);
});

async function exerciseTopology(page: Page, testInfo: TestInfo, rounds: number, intervalMs = 0) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/dashboard*", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dashboard) }));
  await page.route("**/api/ospf", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ domains: [domain], layout, inventory, inventoryRevision: 1 }) }));
  await page.route("**/api/ospf/render", route => route.fulfill({ json: { configs: [] } }));
  await page.route("**/api/ospf/*/runtime", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ nodes: nodes.map((node) => ({ nodeId: node.id, name: node.name, runtime: { reachable: true, error: null, v2: { state: "Full/PtP", neighbors: 5, routes: 10 }, v3: { state: "Full/PtP", neighbors: 5, routes: 10 }, neighbors: [], routes: [], routesTruncated: false, interfaces: [] } })) }) }));
  await page.route("**/api/nodes/*/interfaces", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interfaces: ["eth0", "pressure0"] }) }));
  await page.route("**/api/ospf/layout", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ layout, inventory, inventoryRevision: 1 }) }));
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  const password = "playwright-admin-password";
  await page.locator("#authPassword").fill(password);
  if ((await title.textContent()) === "设置管理密码") await page.locator("#authConfirmation").fill(password);
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
  await page.locator("#ospfWorkspaceTab").click();
  const warning = page.locator("#ospfWarningDialog");
  if (await warning.isVisible()) await warning.getByRole("button", { name: "我已了解风险，继续" }).click();
  await expect(page.locator("#ospfWorkspace")).toBeVisible();
  await expect(page.locator(".ospf-topology-node")).toHaveCount(20);
  await expect(page.locator(".ospf-link")).toHaveCount(100);
  const canvas = page.locator(".ospf-topology-canvas");
  await expect(page.getByRole("button", { name: "预检配置", exact: true })).toBeEnabled();
  await canvas.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
  const panX = () => canvas.locator(".ospf-topology-world").evaluate(world =>
    new DOMMatrixReadOnly(getComputedStyle(world).transform).m41);
  const initialX = await panX();
  const assertFit = async () => {
    const outside = await canvas.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return Array.from(element.querySelectorAll(".ospf-topology-node, .ospf-topology-zoom")).filter(item => {
        const rect = item.getBoundingClientRect();
        return rect.left < bounds.left || rect.right > bounds.right || rect.top < bounds.top || rect.bottom > bounds.bottom;
      }).length;
    });
    expect(outside).toBe(0);
  };
  const zoom = page.locator(".ospf-topology-zoom span");
  const initialZoom = Number.parseInt(await zoom.innerText(), 10);
  const started = Date.now();
  await expect(page.locator(".ospf-load-status.error")).toHaveCount(0, { timeout: 1000 });
  await expect(page.locator(".ospf-health-grid")).not.toContainText("有待应用修改", { timeout: 1000 });
  await assertFit();
  for (let round = 0; round < rounds; round += 1) {
    await page.getByRole("button", { name: "放大拓扑" }).click();
    if (round % 10 === 0) await expect(zoom).toHaveText(`${initialZoom + 10}%`);
    await page.getByRole("button", { name: "缩小拓扑" }).click();
    // Scrolling a zoom button into view can move the canvas. Find real
    // empty space after each zoom. The endpoint picker shares the bottom
    // edge with the zoom bar and takes native pointer capture when pressed.
    const point = await canvas.evaluate(element => {
      const rect = element.getBoundingClientRect();
      for (let y = Math.min(innerHeight - 10, rect.bottom - 20); y > Math.max(0, rect.top); y -= 20) {
        for (let x = Math.ceil(rect.left + 60); x < rect.right - 60; x += 40) {
          const target = document.elementFromPoint(x, y);
          if (target && element.contains(target) && !target.closest("button, input, select, .topology-controls, [data-edge], .ospf-topology-zoom, .ospf-link-hit, .ospf-link-label")) {
            return { x, y };
          }
        }
      }
      throw new Error("找不到可平移的画布空白区域");
    });
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + (round % 2 ? 40 : -40), point.y, { steps: 2 });
    await page.mouse.up();
    expect(await panX()).toBeCloseTo(initialX - (round % 2 ? 0 : 40), 1);
    if (round % 10 === 0) {
      await expect(zoom).toHaveText(`${initialZoom}%`);
      await expect(page.locator(".ospf-topology-node")).toHaveCount(20);
      await expect(page.locator(".ospf-link")).toHaveCount(100);
      expect(errors).toEqual([]);
    }
    if (intervalMs) await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  await assertFit();
  await expect(page.locator(".ospf-health-grid")).not.toContainText("有待应用修改");
  await expect(page.locator(".ospf-load-status.error")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("ospf-topology-pressure-final.png"), fullPage: true });
  if (intervalMs) expect(Date.now() - started).toBeGreaterThanOrEqual(3_590_000);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}
