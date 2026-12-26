import { reviewHeaders, deploymentReport, skippedDeployment } from "./review-fixtures";
import { expect, test, type Page } from "@playwright/test";
import type { DashboardResponse } from "../../packages/contracts/src/api";
import type { BgpSession, ChannelPolicy, IbgpDomain, OspfDomain, OspfNodeConfig } from "../../packages/contracts/src/inventory";
import { defaultBgpOptions, defaultChannel } from "../../apps/web/src/sessions/session-draft";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.request.post("/api/auth/logout");
});

async function login(page: Page) {
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.locator("#authPassword").fill("playwright-admin-password");
  if (await title.textContent() === "设置管理密码") await page.locator("#authConfirmation").fill("playwright-admin-password");
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
}

const transit = "0.0.0.8";
const backbone = "0.0.0.0";
const managed = ["local", "edge", "standby", "spare"].map((id, i) => ({
  id, name: "Router " + id, transport: "agent", routerId: "192.0.2." + (i + 1), igpAddress: "10.0.0." + (i + 1),
}));
const policy = (formAction: "all" | "none"): ChannelPolicy => ({
  mode: "form", formAction, steps: [{ type: "form" }], filterId: null, inlineFilterSource: null,
});
function sampleDomain(): OspfDomain {
  return {
    id: "backhaul", name: "Live backhaul", layout: {},
    nodeConfigs: managed.slice(0, 3).map(({ id, routerId }, index): OspfNodeConfig => ({
      nodeId: id, enabled: true, versions: ["ospfv2"], routerId,
      importPolicies: { ospfv2: policy(index === 1 ? "none" : "all"), ospfv3: policy("all") },
      exportPolicies: { ospfv2: policy("none"), ospfv3: policy("none") },
      exportDefineIds: { ospfv2: null, ospfv3: null }, bfd: false, gracefulRestart: false, redistributeStatic: false,
      areaOptions: {
        [backbone]: {},
        [transit]: { defaultCost: 100 + index, networks: [{ prefix: "198.51.100.0/24", hidden: true }] },
      },
      virtualLinks: index === 2 ? [] : [{ id: "192.0.2." + (index ? 1 : 2), area: transit }],
    })),
    links: ["uplink", "backup"].map((id, i) => ({
      id, fromNodeId: "local", toNodeId: "edge", area: transit, cost: 30, hello: 10, dead: 40,
      localInterface: "eth" + i, remoteInterface: "wan" + i, passive: false, authentication: "none",
      options: { type: "nbma", neighbors: [] },
    })),
  };
}
type Submission = OspfDomain & { mode: string; inventoryRevision: number };
function state() {
  return {
    live: sampleDomain() as OspfDomain | null, saved: null as OspfDomain | null, legacy: false,
    revision: 12, dashboardRevision: 11, nodes: managed, dashboardNodes: managed.slice(0, 2),
    reads: 0, writes: [] as Submission[], previews: [] as Submission[], errors: [] as string[],
  };
}

const nameField = (page: Page) => page.getByRole("textbox", { name: /OSPF 域名称/ });
const nav = (page: Page, name: string) => page.locator(".ospf-inspector-nav").getByRole("button", { name, exact: true });
async function open(page: Page, h = state()) {
  page.on("pageerror", error => h.errors.push(error.message));
  await page.route("**/api/dashboard*", async route => {
    const response = await route.fetch();
    const data: DashboardResponse = await response.json();
    const template = data.inventory.nodes[0];
    if (!template) throw new Error("Missing managed node in isolated fixture");
    const nodes = h.dashboardNodes.map(node => ({ ...template, ...node }));
    return route.fulfill({ response, json: {
      ...data, healthScope: "all", inventoryRevision: h.dashboardRevision,
      inventory: { ...data.inventory, nodes }, node: nodes[0], selection: { nodeId: nodes[0]?.id, peerId: null },
      selectedPeer: null, peers: [], runtime: { ...data.runtime, nodeId: nodes[0]?.id },
    } });
  });
  let stamp = Date.parse("2026-12-26T00:00:00Z");
  await page.route("**/api/ospf", route => {
    h.reads++;
    const active = h.live ? [h.live] : [];
    const snapshot = h.saved ?? h.live;
    const inventory = h.legacy ? { ospfDomains: active } : { ospfDomains: active, nodes: h.nodes, filters: [], functions: [], defines: [] };
    return route.fulfill({ json: {
      domains: snapshot ? [snapshot] : [], inventory, inventoryRevision: h.legacy ? null : h.revision, layout: {},
      drafts: h.saved ? { backhaul: { domain: h.saved, inventoryRevision: h.revision, savedAt: new Date(stamp).toISOString() } } : {},
    } });
  });
  await page.route("**/api/ospf/backhaul", route => {
    const body: Submission = route.request().postDataJSON();
    h.writes.push(body);
    if (route.request().method() === "DELETE") {
      h.live = h.saved = null;
      return route.fulfill({ json: (body as { draftOnly?: boolean }).draftOnly
        ? { draft: true, deletedDraftId: "backhaul", inventoryRevision: h.revision, inventory: { ospfDomains: [] }, deployment: skippedDeployment }
        : { inventoryRevision: ++h.revision, inventory: { ospfDomains: [] }, deployment: deploymentReport() } });
    }
    h.saved = { ...body, layout: body.layout ?? {} };
    return route.fulfill({ json: { domain: h.saved, draft: true, savedAt: new Date(++stamp).toISOString(), deployment: skippedDeployment, inventoryRevision: h.revision } });
  });
  await page.route("**/api/ospf/render", route => route.fulfill({ json: { configs: [] } }));
  await page.route("**/api/ospf/preview", route => {
    const body: Submission = route.request().postDataJSON();
    h.previews.push(body);
    return route.fulfill({ headers: reviewHeaders(route), json: {
      valid: true, inventoryRevision: h.revision, previewId: "inspector", candidateHash: "reviewed",
      domain: body,
      configs: [...new Set([...body.nodeConfigs, ...h.live?.nodeConfigs ?? []].map(config => config.nodeId))].map(nodeId => ({
        nodeId, config: "OSPF candidate", checked: true, diff: { changed: true, added: 1, removed: 0, unified: "+candidate" }, validation: { ok: true },
      })),
    } });
  });
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: { nodes: [
    { nodeId: "local", runtime: {
      v2: { state: "Full/PtP", neighbors: 1, routes: 2 }, v3: { state: "Full/PtP", neighbors: 1, routes: 2 },
      neighbors: [
        { version: "ospfv2", routerId: "192.0.2.23", interface: "eth0", state: "Full/PtP", deadTime: 31.5, address: "10.10.0.123" },
        { version: "ospfv3", routerId: "192.0.2.23", interface: "long-uplink.301", state: "Full/Backup", deadTime: 36,
          address: "fe80:0000:0000:0000:1111:2222:3333:4444%long-uplink.301" },
      ], routes: [],
    } },
  ] } }));
  await page.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["eth0", "eth1", "wan0", "wan1"] } }));
  await login(page);
  await page.locator("#ospfWorkspaceTab").click();
  const warning = page.locator("#ospfWarningDialog");
  if (await warning.isVisible()) await warning.getByRole("button", { name: "我已了解风险，继续" }).click();
  await expect(nameField(page)).toBeEnabled();
  await expect(nameField(page)).toHaveValue(h.saved?.name ?? h.live?.name ?? "新 OSPF 域");
  return h;
}
async function save(page: Page, h: ReturnType<typeof state>) {
  const count = h.writes.length;
  await page.getByRole("button", { name: "保存草稿", exact: true }).click();
  await expect.poll(() => h.writes.length).toBe(count + 1);
  await expect(nameField(page)).toBeEnabled();
  expect(h.errors).toEqual([]);
  const body = h.writes.at(-1);
  if (!body) throw new Error("Expected draft submission");
  expect(body.mode).toBe("draft");
  return body;
}
async function refreshResources(page: Page) {
  const button = page.getByRole("button", { name: "刷新列表", exact: true });
  const request = page.waitForResponse(response => new URL(response.url()).pathname === "/api/dashboard");
  await button.click();
  await request;
  await expect(button).toBeEnabled();
  await page.locator("#ospfWorkspaceTab").click();
}
async function confirmMessage(page: Page, action: () => Promise<unknown>, accept: boolean) {
  const dialog = page.waitForEvent("dialog");
  const finished = action();
  const message = await dialog;
  if (accept) await message.accept();
  else await message.dismiss();
  await finished;
  return message.message();
}

test("OSPF renaming uses the domain inventory revision and keeps disconnected members missing from the dashboard", async ({ page }) => {
  const h = await open(page);
  await expect(page.locator(".ospf-topology-node")).toHaveCount(4);
  await expect(page.locator(".ospf-node-row").filter({ hasText: "Router standby" })).toBeVisible();
  await nameField(page).fill("Revised backhaul");
  const body = await save(page, h);
  expect(body.inventoryRevision).toBe(12);
  expect(body.name).toBe("Revised backhaul");
  expect(body.nodeConfigs.map(member => member.nodeId)).toEqual(["local", "edge", "standby"]);
  expect(body.nodeConfigs.find(member => member.nodeId === "standby")).toEqual(h.live?.nodeConfigs[2]);
});

test("OSPF reloads a clean workspace after onboarding a second router and suspends automatic refresh for a local draft", async ({ page }) => {
  const h = state();
  h.nodes = h.dashboardNodes = managed.slice(0, 1);
  h.live = null;
  h.dashboardRevision = h.revision;
  await open(page, h);
  await page.getByRole("button", { name: "管理受管节点" }).click();
  h.nodes = h.dashboardNodes = managed.slice(0, 2);
  h.dashboardRevision = ++h.revision;
  await refreshResources(page);
  await expect(page.locator(".ospf-topology-node")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "选择链路端点" })).toBeVisible();
  expect(h.reads).toBe(2);
  await nameField(page).fill("Pending branch");
  await page.locator("#resourceWorkspaceTab").click();
  h.nodes = h.dashboardNodes = managed.slice(0, 3);
  h.dashboardRevision = ++h.revision;
  await refreshResources(page);
  await expect(page.locator(".ospf-conflict-panel")).toContainText("本地草稿仍保留");
  await expect(page.getByRole("button", { name: "保存草稿", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "保存并应用", exact: true })).toBeDisabled();
  await expect(nameField(page)).toHaveValue("Pending branch");
  expect(h.reads).toBe(2);
  await page.getByRole("button", { name: "加载最新版本并对比" }).click();
  await page.getByRole("button", { name: "保留草稿并重新预检" }).click();
  await expect(page.locator(".ospf-preview-dialog")).toBeVisible();
  await expect(page.locator(".ospf-topology-node")).toHaveCount(3);
  expect(h.previews.at(-1)).toMatchObject({ name: "Pending branch", inventoryRevision: h.revision });
  expect(h.writes).toEqual([]);
  expect(h.errors).toEqual([]);
});

test("legacy OSPF inventory changes never copy a removed node's open form into the next member", async ({ page }) => {
  const h = state();
  h.legacy = true;
  await open(page, h);
  await nav(page, "节点").click();
  await page.locator("#ospf-router-id").fill("192.0.2.77");
  await page.locator("#resourceWorkspaceTab").click();
  h.dashboardNodes = managed.slice(1, 3);
  h.dashboardRevision++;
  await refreshResources(page);
  await nav(page, "节点").click();
  await expect(page.locator("#ospf-router-id")).toHaveValue("192.0.2.2");
  await page.getByRole("button", { name: "预检配置", exact: true }).click();
  await expect(page.locator(".ospf-preview-dialog")).toBeVisible();
  const configs = h.previews.at(-1)?.nodeConfigs;
  const edge = configs?.find(member => member.nodeId === "edge");
  expect(edge?.routerId).toBe("192.0.2.2");
  expect(edge?.areaOptions?.[transit]?.defaultCost).toBe(101);
  expect(edge?.importPolicies.ospfv2.formAction).toBe("none");
  expect(configs?.find(member => member.nodeId === "local")?.routerId).toBe("192.0.2.77");
  expect(h.errors).toEqual([]);
});

test("OSPF area Networks keep Hidden metadata across node and area inspectors", async ({ page }) => {
  const h = await open(page);
  const area = page.locator(".ospf-area-card").filter({ hasText: transit });
  await area.locator(".ospf-area-select").click();
  const networks = area.locator(".ospf-area-entry-group").filter({ hasText: "Networks" });
  await expect(networks.getByLabel("Hidden")).toBeChecked();
  await networks.getByLabel("前缀").fill("192.0.2.0/24");
  await networks.getByRole("button", { name: "添加 Networks" }).click();
  const added = networks.getByLabel("前缀").last();
  await expect(added).toBeFocused();
  await added.pressSequentially("203.0.113.0/24");
  await nav(page, "节点").click();
  await page.locator(".ospf-advanced > summary").click();
  await expect(networks.getByLabel("Hidden").first()).toBeChecked();
  await expect(networks.getByLabel("前缀").last()).toHaveValue("203.0.113.0/24");
  const body = await save(page, h);
  expect(body.nodeConfigs[0]?.areaOptions?.[transit]?.networks).toEqual([
    { prefix: "192.0.2.0/24", hidden: true }, { prefix: "203.0.113.0/24" },
  ]);
  expect(body.nodeConfigs[1]?.areaOptions?.[transit]?.networks).toEqual([{ prefix: "198.51.100.0/24", hidden: true }]);
});

test("OSPF refuses non-member area edits until explicit onboarding and scopes changes to that router", async ({ page }) => {
  const h = await open(page);
  await page.locator(".ospf-node-row").filter({ hasText: "Router spare" }).click();
  await nav(page, "Area").click();
  await expect(page.locator(".ospf-area-inspector")).toContainText("Router spare");
  await expect(page.getByRole("button", { name: /添加 Area/ })).toHaveCount(0);
  await page.getByRole("button", { name: "加入本域并启用 OSPF" }).click();
  await expect(page.locator(".ospf-area-card")).toHaveCount(0);
  await page.getByRole("button", { name: /添加 Area/ }).click();
  await page.getByLabel("Default Cost", { exact: true }).fill("79");
  const body = await save(page, h);
  expect(body.nodeConfigs.find(member => member.nodeId === "spare")).toMatchObject({
    enabled: true, areaOptions: { "0.0.0.1": { defaultCost: 79 } },
  });
  expect(body.nodeConfigs[0]?.areaOptions).not.toHaveProperty("0.0.0.1");
});

test("removing a selected OSPF area cleans all members and virtual links once, after explicit consent", async ({ page }) => {
  const h = await open(page);
  const card = page.locator(".ospf-area-card").filter({ hasText: transit });
  await card.locator(".ospf-area-select").click();
  await card.locator(".ospf-area-advanced-details > summary").click();
  const remove = () => card.getByRole("button", { name: "从全域删除" }).click();
  const cancelled = await confirmMessage(page, remove, false);
  expect(cancelled).toContain("3 个节点");
  expect(cancelled).toContain("删除 2 条虚链路");
  expect(cancelled).toContain("2 条链路移到 Backbone");
  await expect(card).toBeVisible();
  await confirmMessage(page, remove, true);
  await expect(card).toHaveCount(0);
  await expect(page.locator(".ospf-area-advanced-details")).toHaveCount(0);
  await nav(page, "节点").click();
  await nav(page, "Area").click();
  await expect(card).toHaveCount(0);
  const body = await save(page, h);
  expect(body.links.map(link => link.area)).toEqual([backbone, backbone]);
  for (const config of body.nodeConfigs) {
    expect(Object.keys(config.areaOptions ?? {})).toEqual([backbone]);
    expect(config.virtualLinks).toEqual([]);
  }
});

test("OSPF version selection, eligible neighbors and parallel link hit targets stay consistent with submitted data", async ({ page }) => {
  const h = await open(page);
  await nav(page, "节点").click();
  const v2 = page.getByLabel("OSPFv2 · IPv4");
  const v3 = page.getByLabel("OSPFv3 · IPv6");
  await expect(v2).toBeChecked();
  await expect(v2).toBeDisabled();
  await expect(page.locator("#ospfVersionHint")).toContainText("至少启用一个版本");
  await v3.check();
  await v2.uncheck();
  await expect(v3).toBeChecked();
  await expect(v3).toBeDisabled();
  await expect(page.locator(".ospf-link-label")).toHaveCount(1);
  await expect(page.locator(".ospf-link-label")).toHaveText("Cost 30 ×2");
  const first = page.locator('[data-link-id="uplink"]');
  const second = page.locator('[data-link-id="backup"]');
  await first.click();
  await expect(page.locator("#ospf-interface-from")).toHaveValue("eth0");
  await second.click();
  await expect(page.locator("#ospf-interface-from")).toHaveValue("eth1");
  await first.focus();
  await first.press("Enter");
  await expect(page.locator("#ospf-interface-from")).toHaveValue("eth0");
  await page.locator(".ospf-link-advanced > summary").click();
  const nbma = page.getByLabel(/NBMA\/PtMP 邻居/);
  await nbma.pressSequentially("192.0.2.2 eligible, 192.0.2.3");
  await expect(nbma).toHaveValue("192.0.2.2 eligible, 192.0.2.3");
  await page.locator(".ospf-endpoint-mode button").last().click();
  await expect(nbma).toHaveValue("");
  await nbma.pressSequentially("192.0.2.1 eligible");
  await page.locator(".ospf-endpoint-mode button").first().click();
  await expect(nbma).toHaveValue("192.0.2.2 eligible, 192.0.2.3");
  const body = await save(page, h);
  expect(body.nodeConfigs[0]?.versions).toEqual(["ospfv3"]);
  expect(body.links[0]?.localOptions?.neighbors).toEqual([
    { address: "192.0.2.2", eligible: true }, { address: "192.0.2.3", eligible: false },
  ]);
  expect(body.links[0]?.remoteOptions?.neighbors).toEqual([{ address: "192.0.2.1", eligible: true }]);
});

for (const applied of [true, false]) {
  test("OSPF deletion confirms " + (applied ? "both the applied name and the saved draft" : "a saved-only domain without claiming to withdraw live links"), async ({ page }) => {
    const h = state();
    if (!applied) h.live = null;
    h.saved = { ...sampleDomain(), name: "Saved branch" };
    await open(page, h);
    await nameField(page).fill("Unsaved rename");
    const remove = () => page.getByRole("button", { name: "删除域", exact: true }).click();
    const message = await confirmMessage(page, remove, false);
    expect(message).toContain("Saved branch");
    expect(message).toContain("本地未保存的修改");
    expect(message).not.toContain("Unsaved rename");
    if (applied) {
      expect(message).toContain("Live backhaul");
      expect(message).toContain("撤销生效配置及 2 条链路的邻接");
    } else {
      expect(message).not.toContain("Live backhaul");
      expect(message).toContain("不会撤销任何实际邻接");
    }
    expect(h.writes).toEqual([]);
    await expect(nameField(page)).toHaveValue("Unsaved rename");
    await confirmMessage(page, remove, true);
    await expect(nameField(page)).toHaveValue("新 OSPF 域");
    expect(h.writes).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });
}

test("OSPF neighbor details keep a semantic table and wrap long IPv6 zones inside narrow cells", async ({ page }, info) => {
  const h = state();
  h.live?.nodeConfigs[0]?.versions.push("ospfv3");
  await open(page, h);
  await nav(page, "节点").click();
  const button = page.locator(".ospf-inspector-runtime-summary .runtime-summary-card").first();
  // The same remote Router ID on two physical interfaces is two adjacencies.
  await expect(button.locator("strong")).toHaveText("2");
  await button.click();
  const table = page.getByRole("table", { name: "OSPF 邻居" });
  await expect(table.getByRole("columnheader")).toHaveCount(6);
  await expect(table.getByRole("cell")).toHaveCount(12);
  const row = table.locator("tbody tr").last();
  await expect(row).toContainText("fe80:0000:0000:0000:1111:2222:3333:4444%long-uplink.301");
  for (const width of [1280, 430, 375, 320]) {
    await page.setViewportSize({ width, height: 840 });
    const geometry = await table.evaluate(element => {
      const parent = element.parentElement;
      if (!parent) throw new Error("Missing neighbor table wrapper");
      const cells = Array.from(element.querySelectorAll("td"));
      const overflow = cells.filter(cell => cell.scrollWidth > cell.clientWidth + 1).length;
      const labels = cells.filter(cell => cell.querySelector("small")?.getClientRects().length).length;
      const bounds = cells.map(cell => cell.getBoundingClientRect());
      const overlaps = bounds.some((a, index) => bounds.slice(index + 1).some(b =>
        Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1));
      return { overflow, labels, overlaps, scroll: parent.scrollWidth - parent.clientWidth };
    });
    expect(geometry).toMatchObject({ overflow: 0, labels: width === 1280 ? 0 : 12, overlaps: false });
    expect(geometry.scroll).toBeLessThanOrEqual(1);
    if (width === 375) await page.locator(".ospf-runtime-dialog").screenshot({ path: info.outputPath("neighbor-details.png") });
  }
  expect(h.errors).toEqual([]);
});

test("iBGP neighbor previews use opposite session overrides and the dialing router's IPv6 interface", async ({ page }) => {
  const domain: IbgpDomain = {
    id: "core", name: "Core", asn: 64512,
    members: [{ nodeId: "local", address: "192.0.2.1" }, { nodeId: "edge", address: "192.0.2.2" }],
    adjacencies: [{ id: "pair", enabled: true, leftNodeId: "local", rightNodeId: "edge", leftSessionId: "left", rightSessionId: "right" }],
    layout: {},
  };
  const sessions = domain.members.map((member, i): BgpSession => ({
    id: i ? "right" : "left", nodeId: member.nodeId, peerId: "peer_" + i, protocolName: "core_" + i,
    localAddress: i ? "fe80::22%edge1" : "fe80::11%local1", localPort: 179, localAsn: domain.asn,
    enabled: true, sessionType: "ibgp", bgp: { ...defaultBgpOptions(), connectionMode: "direct", interface: i ? "uplink2" : "uplink1" },
    channels: { ipv4: defaultChannel(), ipv6: defaultChannel() },
    managedBy: { kind: "ibgp-domain", domainId: domain.id, adjacencyId: "pair" },
  }));
  await page.route("**/api/ibgp-domains", async route => {
    const response = await route.fetch();
    const { inventory } = await response.json();
    return route.fulfill({ json: {
      domains: [domain], inventory: { ...inventory, sessions, ibgpDomains: [domain] }, inventoryRevision: 5,
    } });
  });
  await login(page);
  await page.locator("#ibgpWorkspaceTab").click();
  await page.getByRole("button", { name: "同时查看双端", exact: true }).click();
  const left = page.locator('.ibgp-side-editor[data-node-id="local"]');
  const right = page.locator('.ibgp-side-editor[data-node-id="edge"]');
  await expect(left.locator(".ibgp-side-heading")).toContainText("fe80::22%local1");
  await expect(right.locator(".ibgp-side-heading")).toContainText("fe80::11%edge1");
  await left.getByLabel(/本端 BGP 地址/).fill("fe80::11");
  await expect(left.locator(".ibgp-side-heading")).toContainText("fe80::22%uplink1");
  await right.getByLabel(/本端 BGP 地址/).fill("192.0.2.88");
  await expect(left.locator(".ibgp-side-heading")).toContainText("192.0.2.88");
});

test("OSPF 未入域节点先加入再编辑，已停用成员仍能修改并保存参数", async ({ page }) => {
  const h = await open(page);
  const spare = page.locator(".ospf-node-row").filter({ hasText: "Router spare" });
  await spare.click();
  const editor = page.locator(".ospf-editor");
  await expect(editor).toHaveCount(0);
  await expect(page.locator(".ospf-join-member")).toContainText("未加入本域");
  await page.getByRole("button", { name: "加入本域并启用 OSPF" }).click();
  await expect(editor.getByLabel("启用 OSPF")).toBeChecked();
  await page.locator("#ospf-router-id").fill("192.0.2.240");
  await editor.getByLabel("启用 OSPF").uncheck();
  await page.locator("#ospf-router-id").fill("192.0.2.241");
  await page.locator(".ospf-node-row").filter({ hasText: "Router local" }).click();
  await spare.click();
  await expect(page.locator("#ospf-router-id")).toHaveValue("192.0.2.241");
  await expect(editor.getByLabel("启用 OSPF")).not.toBeChecked();
  const submitted = await save(page, h);
  expect(submitted.nodeConfigs.find(config => config.nodeId === "spare")).toMatchObject({
    enabled: false, routerId: "192.0.2.241",
  });
});

function divergingTopologies() {
  const h = state();
  const saved = sampleDomain();
  const member = saved.nodeConfigs[0], link = saved.links[0];
  if (!member || !link) throw new Error("Missing local fixture");
  saved.nodeConfigs.push({ ...member, nodeId: "spare", routerId: "192.0.2.4" });
  link.toNodeId = "spare";
  link.remoteInterface = "draft-wan";
  h.saved = saved;
  return h;
}

test("OSPF 路径查询沿已生效的链路，忽略同一接口在草稿中的新对端", async ({ page }) => {
  const calls: string[] = [];
  await page.route("**/api/nodes/*/route-path?*", route => {
    const url = new URL(route.request().url());
    const nodeId = url.pathname.split("/").at(-2);
    if (!nodeId) throw new Error("Missing path endpoint");
    calls.push(nodeId);
    const via = nodeId === "local";
    return route.fulfill({ json: {
      node: { id: nodeId }, target: url.searchParams.get("target"), reachable: true, error: null,
      routes: [{ prefix: "192.0.2.200/32", summary: via ? "unicast" : "dev lo", details: "",
        nextHops: [{ address: via ? "10.0.0.2" : null, interface: via ? "eth0" : "lo" }] }],
    } });
  });
  const h = await open(page, divergingTopologies());
  await page.getByRole("button", { name: "查询路径" }).click();
  const dialog = page.locator(".ospf-path-dialog");
  await expect(dialog).toContainText("已生效");
  await expect(dialog.locator("option[value=spare]")).toHaveCount(0);
  await dialog.locator("select").selectOption("local");
  await dialog.locator("input").fill("192.0.2.200");
  await dialog.locator("button[type=submit]").click();
  await expect.poll(() => calls).toEqual(["local", "edge"]);
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});

test("OSPF 库存移除草稿端点后对照关联接口，明确同意后才剔除并重验", async ({ page }) => {
  const h = await open(page, divergingTopologies());
  await nameField(page).fill("Preserve my edit");
  await page.locator("#resourceWorkspaceTab").click();
  h.nodes = h.dashboardNodes = managed.slice(0, 3);
  h.dashboardRevision = ++h.revision;
  await refreshResources(page);
  await page.getByRole("button", { name: "加载最新版本并对比" }).click();
  const missing = page.locator(".ospf-missing-members");
  await expect(missing).toContainText("Router spare");
  await expect(missing).toContainText("draft-wan");
  const remove = () => page.getByRole("button", { name: "移除缺失节点和关联链路并重新预检" }).click();
  expect(await confirmMessage(page, remove, false)).toContain("1 条关联链路");
  await expect(missing).toBeVisible();
  expect(h.previews).toHaveLength(0);
  await confirmMessage(page, remove, true);
  await expect(page.locator(".ospf-preview-dialog")).toBeVisible();
  const preview = h.previews.at(-1);
  expect(preview?.nodeConfigs.map(node => node.nodeId)).toEqual(["local", "edge", "standby"]);
  expect(preview?.links.map(link => link.id)).toEqual(["backup"]);
  expect(preview?.name).toBe("Preserve my edit");
  expect(h.writes).toHaveLength(0);
  expect(h.errors).toEqual([]);
});
