import { expect, test, type Route } from "@playwright/test";
import { reviewHeaders, deploymentReport, skippedDeployment } from "./review-fixtures";
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });

type NodeId = "local" | "edge" | "core" | "backup";

const nodes = [
  { id: "local", kind: "managed-node", name: "E2E Router Alpha", transport: "agent", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "default", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "192.0.2.1", igpAddress: "10.255.23.1", listenPort: 179 },
  { id: "edge", kind: "managed-node", name: "E2E Router Beta", transport: "agent", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "default", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "192.0.2.2", igpAddress: "10.255.23.2", listenPort: 179 },
  { id: "core", kind: "managed-node", name: "E2E Router Gamma", transport: "agent", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "default", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "192.0.2.3", igpAddress: "10.255.34.1", listenPort: 179 },
  { id: "backup", kind: "managed-node", name: "E2E Router Delta", transport: "agent", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "default", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "192.0.2.4", igpAddress: "10.255.34.2", listenPort: 179 },
];

const inventory = {
  version: 28,
  nodes,
  peers: [],
  defines: [
    { id: "define_v4", nodeIds: null, label: "OSPF IPv4 出口", name: "OSPF_V4_EXPORT", type: "cidr4", entries: ["198.18.0.0/24"], enabled: true, entrySource: { kind: "manual" } },
    { id: "define_v6", nodeIds: null, label: "OSPF IPv6 出口", name: "OSPF_V6_EXPORT", type: "cidr6", entries: ["2001:db8:198:18::/64"], enabled: true, entrySource: { kind: "manual" } },
  ],
  functions: [
    { id: "fn_accept", nodeIds: null, label: "接受 OSPF", name: "ospf_accept", source: "function ospf_accept() { return true; }", callable: true, enabled: true },
    { id: "fn_reject", nodeIds: null, label: "拒绝 OSPF", name: "ospf_reject", source: "function ospf_reject() { return false; }", callable: true, enabled: true },
  ],
  filters: [], rpki: [], staticProtocols: [], sourcePolicies: [], sessions: [], ibgpDomains: [],
  ospfDomains: [], ospfLayout: {},
};

const domain = {
  id: "ospf_e2e",
  name: "E2E OSPF 域",
  nodeConfigs: nodes.map((node, index) => ({
    nodeId: node.id,
    enabled: true,
    versions: index === 3 ? ["ospfv3"] : ["ospfv2", "ospfv3"],
    routerId: node.routerId,
    importPolicies: {
      ospfv2: { mode: "combined", formAction: "all", filterId: null, steps: [{ type: "form" }] },
      ospfv3: { mode: "combined", formAction: "all", filterId: null, steps: [{ type: "form" }] },
    },
    exportPolicies: {
      ospfv2: { mode: "combined", formAction: "cidr", filterId: null, steps: [{ type: "form" }] },
      ospfv3: { mode: "combined", formAction: "cidr", filterId: null, steps: [{ type: "form" }] },
    },
    exportDefineIds: { ospfv2: "define_v4", ospfv3: "define_v6" },
    bfd: false,
    gracefulRestart: true,
    redistributeStatic: false,
    protocolOptions: { rfc1583compat: false, rfc5838: true, instanceId: null, stubRouter: false, tick: null, ecmp: null, ecmpLimit: null, mergeExternal: false, gracefulRestartMode: "aware", gracefulRestartTime: null },
    areaOptions: {},
    virtualLinks: [],
  })),
  links: [
    { id: "link_ab", fromNodeId: "local", toNodeId: "edge", area: "0.0.0.0", localInterface: "bbtest23", remoteInterface: "bbtest23", cost: 10, hello: 10, dead: 40, passive: false, authentication: "none", options: { type: "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [] } },
    { id: "link_bc", fromNodeId: "edge", toNodeId: "core", area: "0.0.0.0", localInterface: "bbtest24", remoteInterface: "bbtest34", cost: 10, hello: 10, dead: 40, passive: false, authentication: "none", options: { type: "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [] } },
  ],
  layout: { local: { x: 800, y: 650, locked: false }, edge: { x: 1100, y: 650, locked: false }, core: { x: 1400, y: 650, locked: false }, backup: { x: 1700, y: 650, locked: false } },
};

const runtime = {
  nodes: nodes.map((node, index) => ({
    nodeId: node.id,
    name: node.name,
    runtime: {
      v2: { state: index === 3 ? null : "Full/PtP", neighbors: index === 3 ? 0 : index === 1 ? 2 : 1, routes: index === 3 ? null : 2 },
      v3: { state: index === 3 ? "Full/PtP" : "Full/PtP", neighbors: 1, routes: 1 },
      neighbors: [
        { version: "ospfv2", routerId: "192.0.2.2", priority: 1, state: "Full/PtP", deadTime: 31.5, interface: "bbtest23", address: "192.0.2.2" },
        { version: "ospfv3", routerId: "192.0.2.3", priority: 1, state: "Full/PtP", deadTime: 30, interface: "bbtest34", address: "fe80::3" },
      ],
      routes: [
        { version: "ospfv2", prefix: "198.18.0.1/32", summary: "unicast [ospf_e2e 00:00:01]", details: "via 10.255.23.1 on bbtest23" },
        { version: "ospfv3", prefix: "2001:db8:198:18::1/128", summary: "unicast [ospf_e2e 00:00:01]", details: "via fe80::2 on bbtest23" },
      ],
      routesTruncated: false,
    },
  })),
};

function dashboardPayload() {
  return {
    inventory,
    selection: { nodeId: "local", peerId: null },
    node: nodes[0], peers: [], cidrDefines: { ipv4: [inventory.defines[0]], ipv6: [inventory.defines[1]] },
    defines: inventory.defines, functions: inventory.functions, filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], selectedPeer: null,
    runtime: { nodeId: "local", reachable: true, bird2: true, version: "2.19.2", protocols: [], error: null },
    health: { status: "ready", totalNodes: nodes.length, onlineNodes: nodes.length, activeSessions: 0, normalSessions: 0, abnormalSessions: 0, nodeStatuses: nodes.map((node) => ({ nodeId: node.id, name: node.name, status: "ready", reachable: true, bird2: true, version: "2.19.2", error: null, activeSessions: 0, normalSessions: 0 })) },
    established: false, config: "", events: [],
  };
}

async function authenticate(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api/ospf/render", (route) => {
    const draft = route.request().postDataJSON() as typeof domain;
    return route.fulfill({ json: { configs: draft.nodeConfigs.map((config) => ({ nodeId: config.nodeId, config: `protocol ospf v2 birdbox_ospf_${draft.id}_ospfv2 {\n  router id ${config.routerId};\n}` })) } });
  });
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  const password = "playwright-admin-password";
  await page.locator("#authPassword").fill(password);
  if (await title.textContent() === "设置管理密码") await page.locator("#authConfirmation").fill(password);
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
}

async function openOspfWorkspace(page: import("@playwright/test").Page): Promise<void> {
  await page.locator("#ospfWorkspaceTab").click();
  const dialog = page.locator("#ospfWarningDialog");
  if (await dialog.isVisible()) await dialog.getByRole("button", { name: "我已了解风险，继续" }).click();
  await expect(page.locator("#ospfWorkspace")).toBeVisible();
}

test("OSPF 桌面工作区覆盖拓扑、链路、策略、预览、详情和失败恢复", async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  const requests: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("request", (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  await page.route("**/api/dashboard*", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dashboardPayload()) }));
  let saved = structuredClone(domain), revision = 1;
  const writeDomain = (route: Route) => {
    const body = route.request().postDataJSON();
    const next = { ...saved, ...body };
    if (body.mode === "draft") return route.fulfill({ json: {
      domain: next, inventoryRevision: revision, savedAt: new Date().toISOString(), draft: true, deployment: skippedDeployment,
    } });
    saved = next;
    return route.fulfill({ status: route.request().method() === "POST" ? 201 : 200, json: {
      domain: saved, inventory: { ...inventory, ospfDomains: [saved] }, inventoryRevision: ++revision,
      deployment: { ...deploymentReport(nodes.map(node => node.id)), transactionId: "tx_e2e" }, events: [],
    } });
  };
  await page.route("**/api/ospf", route => route.request().method() === "GET" ? route.fulfill({ json: {
    domains: [saved], drafts: {}, layout: saved.layout, inventory: { ...inventory, ospfDomains: [saved] }, inventoryRevision: revision,
  } }) : writeDomain(route));
  await page.route("**/api/ospf/ospf_e2e", route => route.request().method() === "PUT" ? writeDomain(route) : route.continue());
  await page.route("**/api/ospf/*/runtime", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runtime) }));
  await page.route("**/api/ospf/preview", async (route) => await route.fulfill({ headers: reviewHeaders(route), status: 200, contentType: "application/json", body: JSON.stringify({ valid: true, previewId: "preview_e2e", candidateHash: "hash_e2e", domain: route.request().postDataJSON(), inventoryRevision: revision, configs: nodes.map((node) => ({ nodeId: node.id, checked: true, diff: { changed: true, added: 1, removed: 0, unified: "+ candidate" }, config: `protocol ospf v2 ospf_e2e_v2 {\n  router id ${node.routerId};\n}`, validation: { ok: true, stdout: "", stderr: "" } })) }) }));
  await page.route("**/api/ospf/layout", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ layout: saved.layout, inventory, inventoryRevision: revision }) }));
  await page.route("**/api/nodes/*/interfaces", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2) as NodeId;
    const interfaces: Record<NodeId, string[]> = { local: ["bbtest23", "eth0"], edge: ["bbtest23", "bbtest24"], core: ["bbtest34", "eth0"], backup: ["bbtest24"] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interfaces: interfaces[id] ?? [] }) });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  await expect(page.locator(".ospf-topology-node")).toHaveCount(4);
  await expect(page.locator(".ospf-link")).toHaveCount(2);
  await expect(page.locator(".ospf-topology-canvas")).not.toHaveCSS("display", "none");
  await page.screenshot({ path: testInfo.outputPath("ospf-workspace.png"), fullPage: true });

  await page.getByRole("button", { name: /编辑 local 到 edge 的 OSPF 链路/ }).click();
  await expect(page.locator(".ospf-link-editor")).toBeVisible();
  await expect(page.locator(".ospf-link-editor select").first()).toContainText("bbtest23");
  await page.locator('.ospf-link-editor input[type="number"]').first().fill("30");
  await expect(page.locator(".ospf-link-label").first()).toContainText("Cost 30");

  await page.locator(".ospf-inspector-nav").getByRole("button", { name: "节点", exact: true }).click();
  await page.locator(".ospf-node-row").filter({ hasText: "E2E Router Beta" }).click();
  await expect(page.locator(".ospf-link-editor")).toHaveCount(0);
  await expect(page.locator(".ospf-editor")).toContainText("E2E Router Beta");
  await expect(page.locator('.ospf-editor .channel-policy-disclosure[open]')).toHaveCount(0);
  await page.locator('.ospf-editor .channel-policy-disclosure > summary').first().click();
  const policyFunction = page.locator('.policy-block').first().getByLabel("可用 Function");
  await policyFunction.selectOption("fn_accept");
  await page.locator('.policy-block').first().getByRole("button", { name: "添加 Function" }).click();
  await expect(page.locator('.policy-block').first().locator('.function-step.selected').filter({ hasText: "接受 OSPF" })).toHaveCount(1);
  await page.locator(".ospf-node-row").filter({ hasText: "E2E Router Alpha" }).click();
  await expect(page.locator('.policy-block').first().locator('.function-step.selected').filter({ hasText: "接受 OSPF" })).toHaveCount(0);
  await page.locator(".ospf-topology-node").filter({ hasText: "E2E Router Gamma" }).click();
  await expect(page.locator(".ospf-editor")).toContainText("E2E Router Gamma");
  await expect(page.locator(".ospf-link-editor")).toHaveCount(0);

  await page.getByRole("button", { name: "全屏查看" }).click();
  await expect(page.locator(".ospf-preview-dialog")).toBeVisible();
  await expect(page.locator(".ospf-preview-fullscreen")).toContainText("protocol ospf");
  await page.getByRole("button", { name: "关闭 OSPF 配置预览" }).click();
  await page.getByRole("button", { name: "预检配置" }).click();
  await expect(page.locator(".ospf-preview-dialog")).toContainText("已通过服务端预检");
  await page.getByRole("button", { name: "关闭 OSPF 配置预览" }).click();
  await page.getByRole("button", { name: "保存并应用" }).click();
  await expect(page.locator(".ospf-apply-dialog")).toBeVisible();
  const applyRequest = page.waitForRequest((request) => request.url().includes("/api/ospf") && ["POST", "PUT"].includes(request.method()));
  await page.getByRole("button", { name: "确认应用" }).click();
  const applyPayload = (await applyRequest).postDataJSON() as { previewId?: string; candidateHash?: string };
  expect(applyPayload.previewId).toBe("preview_e2e");
  expect(applyPayload.candidateHash).toBe("hash_e2e");
  await expect(page.locator("#toastRegion .toast.success").filter({ hasText: "OSPF 配置已保存并应用" })).toBeVisible();
  await page.getByRole("button", { name: "关闭 OSPF 应用确认" }).click();

  await page.locator(".ospf-inspector-nav").getByRole("button", { name: "节点", exact: true }).click();
  await page.locator(".ospf-inspector-runtime-summary .runtime-summary-card").nth(0).click();
  await expect(page.locator(".ospf-runtime-dialog")).toBeVisible();
  await expect(page.locator(".ospf-runtime-dialog")).toContainText("192.0.2.2");
  await page.getByRole("button", { name: "关闭 OSPF 运行详情" }).click();
  await page.locator(".ospf-inspector-runtime-summary .runtime-summary-card").nth(1).click();
  await expect(page.locator(".ospf-runtime-dialog")).toContainText("198.18.0.1/32");
  await page.getByRole("button", { name: "关闭 OSPF 运行详情" }).click();

  // Auto-fit depends on the available canvas width.
  const zoom = page.locator(".ospf-topology-zoom span");
  const initialZoom = Number.parseInt(await zoom.innerText(), 10);
  await page.getByRole("button", { name: "放大拓扑" }).click();
  await expect(zoom).toHaveText(`${initialZoom + 10}%`);
  await page.locator(".ospf-topology-zoom").getByRole("button", { name: "重置" }).click();
  await expect(zoom).toHaveText(`${initialZoom}%`);
  const canvas = page.locator(".ospf-topology-canvas");
  await canvas.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
  for (const node of await page.locator(".ospf-topology-node").all()) {
    await expect(node).toBeInViewport({ ratio: 0.98 });
  }
  const topologyNode = page.locator(".ospf-topology-node").first();
  const nodeBefore = await topologyNode.boundingBox();
  if (!nodeBefore) throw new Error("OSPF node is not visible");
  const layoutPatchesBeforeDrag = requests.filter((item) => item === "PATCH /api/ospf/layout").length;
  const dragX = nodeBefore.x + nodeBefore.width / 2;
  const dragY = nodeBefore.y + nodeBefore.height / 2;
  const patch = page.waitForRequest(request => request.method() === "PATCH" && new URL(request.url()).pathname === "/api/ospf/layout");
  await page.mouse.move(dragX, dragY);
  await page.mouse.down();
  await page.mouse.move(dragX + 45, dragY + 35, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => requests.filter((item) => item === "PATCH /api/ospf/layout").length).toBe(layoutPatchesBeforeDrag + 1);
  const nodeAfter = await topologyNode.boundingBox();
  if (!nodeAfter) throw new Error("dragged OSPF node is not visible");
  expect(Math.abs(nodeAfter.x - nodeBefore.x - 45)).toBeLessThan(2);
  expect(Math.abs(nodeAfter.y - nodeBefore.y - 35)).toBeLessThan(2);
  expect(Object.keys((await patch).postDataJSON().layout)).toEqual(["local"]);
  expect(pageErrors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("OSPF 失败保存后恢复交互并可再次操作", async ({ page }) => {
  let saveAttempts = 0;
  let previewAttempts = 0;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/api/dashboard*", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dashboardPayload()) }));
  await page.route("**/api/ospf", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ inventoryRevision: 9, domains: [domain], layout: domain.layout, inventory }) });
    saveAttempts += 1;
    return route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "OSPF 链路 link_ab 接口不合法", events: [] }) });
  });
  await page.route("**/api/ospf/**", async (route) => {
    if (route.request().method() === "PUT") {
      saveAttempts += 1;
      return route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "OSPF 链路 link_ab 接口不合法", events: [] }) });
    }
    return route.continue();
  });
  await page.route("**/api/ospf/preview", async (route) => {
    previewAttempts += 1;
    return route.fulfill({ headers: reviewHeaders(route), status: 200, contentType: "application/json", body: JSON.stringify({
      valid: false,
      diagnostics: [{ nodeId: "local", message: "OSPF 链路 link_ab 接口不合法", code: "OSPF_INTERFACE_INVALID" }],
      configs: [{ nodeId: "local", config: "", validation: { ok: false, stdout: "", stderr: "OSPF 链路 link_ab 接口不合法" } }],
    }) });
  });
  await page.route("**/api/ospf/*/runtime", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runtime) }));
  await page.route("**/api/nodes/*/interfaces", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interfaces: ["bbtest23", "bbtest24"] }) }));
  await authenticate(page);
  await openOspfWorkspace(page);
  await page.getByRole("button", { name: "保存并应用" }).click();
  await expect(page.locator("#toastRegion .toast")).toContainText("OSPF 配置预检失败：OSPF 链路 link_ab 接口不合法");
  await expect(page.locator(".ospf-preview-dialog")).toContainText("预检失败：OSPF 链路 link_ab 接口不合法");
  await page.getByRole("button", { name: "关闭 OSPF 配置预览", exact: true }).click();
  await expect(page.getByRole("button", { name: "保存并应用" })).toBeEnabled();
  await page.getByRole("button", { name: "查询路径" }).click();
  await expect(page.locator(".ospf-path-dialog")).toBeVisible();
  expect(previewAttempts).toBe(1);
  expect(saveAttempts).toBe(0);
  expect(pageErrors).toEqual([]);
});

test("OSPF Area 与节点草稿独立，重复选择节点保留未保存参数", async ({ page }) => {
  const isolated = structuredClone(domain);
  const secondLink = isolated.links[1];
  if (!secondLink) throw new Error("OSPF Area 测试需要第二条链路");
  secondLink.area = "0.0.0.2";
  let submitted: typeof domain | null = null;
  await page.route("**/api/dashboard*", (route) => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", (route) => route.fulfill({ json: { inventoryRevision: 9, domains: [isolated], layout: isolated.layout, inventory } }));
  await page.route("**/api/ospf/*/runtime", (route) => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", (route) => route.fulfill({ json: { interfaces: ["bbtest23", "bbtest24"] } }));
  await page.route("**/api/ospf/preview", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ headers: reviewHeaders(route), json: { valid: true, inventoryRevision: 9, previewId: "preview_area", candidateHash: "hash_area", domain: submitted, configs: isolated.nodeConfigs.map(({ nodeId }) => ({ nodeId, config: "candidate", validation: { ok: true }, checked: false, diff: { changed: false, added: 0, removed: 0, unified: "" } })) } });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  await expect(page.locator(".ospf-node-stats em.up").first()).toBeVisible();
  await expect(page.locator(".ospf-editor")).not.toBeVisible();
  await page.locator(".ospf-node-row").filter({ hasText: "E2E Router Alpha" }).click();
  const advanced = page.locator("details.ospf-advanced");
  await advanced.locator("summary").first().click();
  await expect(page.locator(".ospf-area-card")).toHaveCount(1);
  await expect(page.locator(".ospf-area-card")).toContainText("Area 0.0.0.0");
  const routerId = page.locator(".ospf-form-grid .field").filter({ hasText: "Router ID" }).locator("input");
  await routerId.fill("192.0.2.99");
  await page.locator(".ospf-node-row").filter({ hasText: "E2E Router Alpha" }).click();
  await expect(routerId).toHaveValue("192.0.2.99");
  await page.getByRole("button", { name: "预检配置" }).click();
  await expect(page.locator(".ospf-preview-dialog")).toBeVisible();
  expect(submitted!.nodeConfigs.find((config) => config.nodeId === "local")!.areaOptions).not.toHaveProperty("0.0.0.2");
  expect(submitted!.nodeConfigs.find((config) => config.nodeId === "local")!.routerId).toBe("192.0.2.99");
});

test("OSPF 域切换和新建保护未保存草稿，取消恢复原选择", async ({ page }) => {
  const other = { ...structuredClone(domain), id: "ospf_other", name: "Other OSPF" };
  await page.route("**/api/dashboard*", (route) => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", (route) => route.fulfill({ json: { inventoryRevision: 9, domains: [domain, other], layout: domain.layout, inventory } }));
  await page.route("**/api/ospf/*/runtime", (route) => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", (route) => route.fulfill({ json: { interfaces: ["bbtest23", "bbtest24"] } }));
  await authenticate(page);
  await openOspfWorkspace(page);
  const picker = page.locator(".ospf-domain-picker select");
  const routerId = page.locator(".ospf-form-grid .field").filter({ hasText: "Router ID" }).locator("input");
  let confirmations = 0;
  let accept = false;
  page.on("dialog", async (dialog) => {
    confirmations += 1;
    expect(dialog.message()).toContain("未保存修改");
    if (accept) await dialog.accept(); else await dialog.dismiss();
  });
  // Hydration and materialization of default advanced options are read-only.
  await picker.selectOption(other.id);
  await expect(picker).toHaveValue(other.id);
  expect(confirmations).toBe(0);
  await page.locator(".ospf-inspector-nav").getByRole("button", { name: "节点", exact: true }).click();
  await routerId.fill("192.0.2.99");
  await picker.selectOption(domain.id);
  await expect(picker).toHaveValue(other.id);
  await expect(routerId).toHaveValue("192.0.2.99");
  expect(confirmations).toBe(1);
  await page.getByRole("button", { name: "新建域" }).click();
  await expect(picker).toHaveValue(other.id);
  await expect(routerId).toHaveValue("192.0.2.99");
  expect(confirmations).toBe(2);
  accept = true;
  await picker.selectOption(domain.id);
  await expect(picker).toHaveValue(domain.id);
  await expect(routerId).toHaveValue("192.0.2.1");
  expect(confirmations).toBe(3);
  await page.getByRole("button", { name: "新建域" }).click();
  await expect(page.getByRole("textbox", { name: "OSPF 域名称" })).toHaveValue("新 OSPF 域");
  expect(confirmations).toBe(3);
});

test("OSPF 20 节点 100 链路拓扑保持可交互", async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const largeNodes = Array.from({ length: 20 }, (_, index) => ({
    ...nodes[index % nodes.length],
    id: `large_${index + 1}`,
    name: `Large Router ${String(index + 1).padStart(2, "0")}`,
    routerId: `192.0.2.${index + 1}`,
    igpAddress: `10.255.${Math.floor(index / 4) + 40}.${(index % 4) + 1}`,
  }));
  const largeLayout = Object.fromEntries(largeNodes.map((node, index) => [node.id, { x: 500 + (index % 5) * 330, y: 400 + Math.floor(index / 5) * 260, locked: false }]));
  const largeLinks = Array.from({ length: 100 }, (_, index) => {
    const from = index % largeNodes.length;
    const to = (from + 1 + Math.floor(index / largeNodes.length)) % largeNodes.length;
    const origin = largeNodes[from];
    const destination = largeNodes[to];
    if (!origin || !destination) throw new Error("大型拓扑测试缺少链路端点");
    return {
      id: `large_link_${index + 1}`,
      fromNodeId: origin.id,
      toNodeId: destination.id,
      area: "0.0.0.0",
      localInterface: `large${from}_${index}`,
      remoteInterface: `large${to}_${index}`,
      cost: 10 + (index % 5),
      hello: 10,
      dead: 40,
      passive: false,
      authentication: "none",
      options: { type: "ptp", deadMode: "count", checkLink: true, ttlSecurity: "off", neighbors: [] },
    };
  });
  const largeDomain = {
    ...domain,
    id: "ospf_large",
    name: "Large OSPF Domain",
    nodeConfigs: largeNodes.map((node) => ({ ...domain.nodeConfigs[0], nodeId: node.id, routerId: node.routerId })),
    links: largeLinks,
    layout: largeLayout,
  };
  const largeInventory = { ...inventory, nodes: largeNodes, ospfDomains: [largeDomain] };
  const baseDashboard = dashboardPayload();
  const initial = largeNodes[0];
  if (!initial) throw new Error("大型拓扑测试缺少选中节点");
  const largeDashboard = {
    ...baseDashboard, inventory: largeInventory, node: initial,
    selection: { nodeId: initial.id, peerId: null }, runtime: { ...baseDashboard.runtime, nodeId: initial.id },
    health: { ...baseDashboard.health, totalNodes: 20, onlineNodes: 20, nodeStatuses: largeNodes.map((node) => ({ nodeId: node.id, name: node.name, status: "ready", reachable: true, bird2: true, version: "2.19.2", error: null, activeSessions: 0, normalSessions: 0 })) },
  };
  const largeRuntime = { nodes: largeNodes.map((node) => ({ nodeId: node.id, name: node.name, runtime: { v2: { state: "Full/PtP", neighbors: 5, routes: 10 }, v3: { state: "Full/PtP", neighbors: 5, routes: 10 }, neighbors: [], routes: [], routesTruncated: false } })) };
  await page.route("**/api/dashboard*", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(largeDashboard) }));
  await page.route("**/api/ospf", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ inventoryRevision: 9, domains: [largeDomain], layout: largeLayout, inventory: largeInventory }) }));
  await page.route("**/api/ospf/*/runtime", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(largeRuntime) }));
  await page.route("**/api/nodes/*/interfaces", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interfaces: ["eth0", "large0"] }) }));
  await authenticate(page);
  const started = Date.now();
  await openOspfWorkspace(page);
  await expect(page.locator("#ospfWorkspace")).toBeVisible();
  await expect(page.locator(".ospf-topology-node")).toHaveCount(20);
  await expect(page.locator(".ospf-link")).toHaveCount(100);
  // Auto-fit depends on the available canvas width.
  const zoom = page.locator(".ospf-topology-zoom span");
  const initialZoom = Number.parseInt(await zoom.innerText(), 10);
  await page.getByRole("button", { name: "放大拓扑" }).click();
  await expect(zoom).toHaveText(`${initialZoom + 10}%`);
  await page.getByRole("button", { name: "缩小拓扑" }).click();
  await expect(zoom).toHaveText(`${initialZoom}%`);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(pageErrors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("ospf-large-topology.png"), fullPage: true });
});

test("OSPF 节点运行态错误在高缩放下仍可见且页面可继续操作", async ({ page }) => {
  const runtimeWithError = {
    nodes: nodes.map((node, index) => ({
      nodeId: node.id,
      name: node.name,
      runtime: index === 1
        ? { error: "节点 OSPF 运行态检查超时", v2: { state: null, neighbors: 0, routes: null }, v3: { state: null, neighbors: 0, routes: null }, neighbors: [], routes: [], routesTruncated: false }
        : { error: null, v2: { state: "Full/PtP", neighbors: 1, routes: 1 }, v3: { state: null, neighbors: 0, routes: null }, neighbors: [], routes: [], routesTruncated: false },
    })),
  };
  await page.route("**/api/dashboard*", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dashboardPayload()) }));
  await page.route("**/api/ospf", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ inventoryRevision: 9, domains: [domain], layout: domain.layout, inventory }) }));
  await page.route("**/api/ospf/*/runtime", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runtimeWithError) }));
  await page.route("**/api/nodes/*/interfaces", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interfaces: ["bbtest23", "bbtest24"] }) }));
  // A narrow CSS viewport models 200% browser zoom without the non-standard
  // `style.zoom` transform, which otherwise reports the transformed canvas as
  // document overflow even though a real browser reflows it.
  await page.setViewportSize({ width: 640, height: 900 });
  await authenticate(page);
  await openOspfWorkspace(page);
  await expect(page.locator("#ospfWorkspace")).toBeVisible();
  await page.locator(".ospf-node-row").filter({ hasText: "E2E Router Beta" }).click();
  await expect(page.locator(".ospf-runtime")).toContainText("节点 OSPF 运行态检查超时");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "预检配置" })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("OSPF 320/375/390/430px 移动布局不重叠且关键操作可见", async ({ page }, testInfo) => {
  await page.route("**/api/dashboard*", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(dashboardPayload()) }));
  await page.route("**/api/ospf", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ inventoryRevision: 9, domains: [domain], layout: domain.layout, inventory }) }));
  await page.route("**/api/ospf/*/runtime", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(runtime) }));
  await page.route("**/api/nodes/*/interfaces", async (route) => await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ interfaces: ["bbtest23", "bbtest24", "eth0"] }) }));
  await page.setViewportSize({ width: 320, height: 844 });
  await authenticate(page);
  await openOspfWorkspace(page);
  for (const width of [320, 375, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator("#ospfWorkspace")).toBeVisible();
    const layout = await page.evaluate(() => {
      const viewport = document.documentElement.clientWidth;
      const selectors = [".ospf-actions > button", ".ospf-topology-actions > button", ".ospf-topology-zoom"];
      const boxes = selectors.flatMap((selector) => [...document.querySelectorAll<HTMLElement>(selector)].map((element) => {
        const rect = element.getBoundingClientRect();
        return { selector, width: rect.width, height: rect.height, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      }));
      return { viewport, boxes, scrollWidth: document.documentElement.scrollWidth };
    });
    expect(layout.scrollWidth).toBeLessThanOrEqual(width);
    for (const box of layout.boxes) {
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);
      expect(box.left).toBeGreaterThanOrEqual(-1);
      expect(box.right).toBeLessThanOrEqual(width + 1);
    }
    await expect(page.getByRole("button", { name: "预检配置" })).toBeVisible();
    await expect(page.getByRole("button", { name: "保存并应用" })).toBeVisible();
    await expect(page.getByRole("button", { name: "查询路径" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`ospf-mobile-${width}.png`), fullPage: true });
  }
});

type ReviewedOspfRequest = {
  name: string;
  inventoryRevision: number;
  draftSavedAt: string | null;
  useActiveCredentials?: boolean;
  layout?: typeof domain.layout;
  previewId?: string;
};

function reviewedOspfResponse(route: Route) {
  return {
    valid: true, previewId: "review-local", candidateHash: "candidate-local", inventoryRevision: 9,
    domain: route.request().postDataJSON(),
    configs: nodes.map(({ id: nodeId }) => ({
      nodeId, config: `protocol ospf ` + nodeId,
      checked: nodeId === "local", diff: { changed: nodeId === "local", added: 1, removed: 0, unified: nodeId === "local" ? "+candidate" : "" }, validation: { ok: true },
    })),
  };
}

test("OSPF 切换域独立恢复版本，移动节点不撤销预检，应用仅列出变化节点", async ({ page }) => {
  const other = { ...domain, id: "saved", name: "旧版本草稿" };
  const requests: ReviewedOspfRequest[] = [];
  const runtimeRequests: string[] = [];
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: {
    domains: [domain, other], inventory: { ...inventory, ospfDomains: [domain] }, inventoryRevision: 9, layout: domain.layout,
    drafts: { saved: { domain: other, inventoryRevision: 8, savedAt: "2026-01-21T12:00:00.000Z" } },
  } }));
  await page.route("**/api/ospf/*/runtime", route => {
    runtimeRequests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: runtime });
  });
  await page.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["bbtest23"] } }));
  await page.route("**/api/ospf/preview", route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ headers: reviewHeaders(route), json: reviewedOspfResponse(route) });
  });
  await page.route("**/api/ospf/layout", route => route.fulfill({ json: { ...route.request().postDataJSON(), inventoryRevision: 9 } }));
  await authenticate(page);
  await openOspfWorkspace(page);
  const picker = page.locator(".ospf-domain-picker select");
  await expect(picker).toHaveValue(domain.id);
  await picker.selectOption(other.id);
  await expect(page.locator(".ospf-conflict-panel")).toContainText("库存已变化");
  await expect(page.locator(".ospf-domain-name")).toHaveValue(other.name);
  await picker.selectOption(domain.id);
  await expect(page.locator(".ospf-conflict-panel")).toHaveCount(0);
  await expect(page.locator(".ospf-domain-name")).toHaveValue(domain.name);
  expect(runtimeRequests).not.toContain("/api/ospf/saved/runtime");

  await page.getByRole("button", { name: "预检配置", exact: true }).click();
  await page.getByRole("button", { name: "关闭 OSPF 配置预览" }).click();
  await expect(page.locator(".ospf-preview-dialog")).toBeHidden();
  expect(requests[0]).toMatchObject({ inventoryRevision: 9, draftSavedAt: null, name: domain.name });
  expect(requests[0]).not.toHaveProperty("layout");
  const canvas = page.locator(".ospf-topology-canvas");
  await canvas.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
  const node = await canvas.locator(".ospf-topology-node").first().boundingBox();
  if (!node) throw new Error("OSPF 节点未加载");
  const patch = page.waitForRequest(request => request.method() === "PATCH" && request.url().endsWith("/api/ospf/layout"));
  const x = node.x + node.width / 2, y = node.y + node.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 30, y + 20, { steps: 4 });
  await page.mouse.up();
  expect(Object.keys((await patch).postDataJSON().layout)).toEqual(["local"]);
  await page.getByRole("button", { name: "保存并应用", exact: true }).click();
  const rows = page.locator(".ospf-apply-list .ospf-apply-row");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("E2E Router Alpha");
  expect(requests).toHaveLength(1);
});

test("OSPF 保留内容相同的旧版草稿后切换域无需丢弃修改", async ({ page }) => {
  const saved = {
    ...domain, id: "saved", name: "已保存草稿",
    links: domain.links.map(link => ({
      ...link, areaId: "backbone",
      endpoints: [
        { nodeId: link.fromNodeId, interfaceName: link.localInterface },
        { nodeId: link.toNodeId, interfaceName: link.remoteInterface },
      ],
    })),
  };
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: {
    domains: [domain, saved], inventory: { ...inventory, ospfDomains: [domain] }, inventoryRevision: 9,
    drafts: { saved: { domain: saved, inventoryRevision: 8, savedAt: "2026-01-21T12:00:00.000Z" } },
  } }));
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["bbtest23"] } }));
  await page.route("**/api/ospf/preview", route => route.fulfill({ headers: reviewHeaders(route), json: reviewedOspfResponse(route) }));
  await authenticate(page);
  await openOspfWorkspace(page);
  const picker = page.locator(".ospf-domain-picker select");
  await picker.selectOption(saved.id);
  await page.getByRole("button", { name: "加载最新版本并对比" }).click();
  await page.getByRole("button", { name: "保留草稿并重新预检" }).click();
  await page.getByRole("button", { name: "关闭 OSPF 配置预览" }).click();
  const prompts: string[] = [];
  page.on("dialog", async dialog => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await picker.selectOption(domain.id);
  expect(prompts).toEqual([]);
  await expect(picker).toHaveValue(domain.id);
});

test("OSPF 保存回执与读回草稿不符时保留本地编辑和离开确认", async ({ page }) => {
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: {
    inventoryRevision: 9, domains: [domain], layout: domain.layout, drafts: {},
    inventory: { ...inventory, ospfDomains: [domain] },
  } }));
  await page.route("**/api/ospf/ospf_e2e", route => route.fulfill({ json: {
    domain: { ...domain, ...route.request().postDataJSON() }, inventoryRevision: 9,
    savedAt: "2026-01-21T12:00:00.008Z", draft: true, deployment: skippedDeployment,
  } }));
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["bbtest23"] } }));
  await authenticate(page);
  await openOspfWorkspace(page);
  const name = page.locator(".ospf-domain-name");
  await expect(name).toHaveValue(domain.name);
  await name.fill("仅本地可见");
  await page.getByRole("button", { name: "保存草稿", exact: true }).click();
  await expect(page.locator(".ospf-conflict-panel")).toContainText("无法核对最新版本");
  await expect(page.locator(".ospf-health-grid")).toContainText("有待应用修改");
  const prompts: string[] = [];
  page.on("dialog", async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); });
  await page.getByRole("button", { name: "新建域" }).click();
  expect(prompts).toEqual([expect.stringContaining("未保存修改")]);
  await expect(name).toHaveValue("仅本地可见");
});

test("OSPF 两个窗口并发保存时可对比生效配置和新草稿，保留本地编辑后重新预检", async ({ page, context }) => {
  const stamp = "2026-01-21T12:00:00.008Z";
  let draft: ReviewedOspfRequest | undefined;
  const previewRequests: ReviewedOspfRequest[] = [];
  const writes: ReviewedOspfRequest[] = [];
  await context.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await context.route("**/api/ospf", route => route.fulfill({ json: {
    domains: [domain], inventory: { ...inventory, ospfDomains: [domain] }, inventoryRevision: 9, layout: domain.layout,
    drafts: draft ? { [domain.id]: { domain: draft, inventoryRevision: 9, savedAt: stamp } } : {},
  } }));
  await context.route("**/api/ospf/ospf_e2e", route => {
    const body: ReviewedOspfRequest = route.request().postDataJSON();
    writes.push(body);
    if (draft && body.draftSavedAt !== stamp) {
      return route.fulfill({ status: 409, json: { code: "STATE_CONFLICT", error: "OSPF 草稿已被其他操作修改" } });
    }
    draft = { ...body, layout: body.layout ?? domain.layout };
    return route.fulfill({ json: { domain: { ...domain, ...draft }, inventoryRevision: 9, savedAt: stamp, draft: true, deployment: skippedDeployment } });
  });
  await context.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await context.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["bbtest23"] } }));
  await context.route("**/api/ospf/render", route => route.fulfill({ json: { configs: [] } }));
  await context.route("**/api/ospf/preview", route => {
    previewRequests.push(route.request().postDataJSON());
    return route.fulfill({ headers: reviewHeaders(route), json: reviewedOspfResponse(route) });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  const other = await context.newPage();
  await other.goto("/");
  await openOspfWorkspace(other);
  await expect(other.locator(".ospf-domain-name")).toHaveValue(domain.name);
  await page.locator(".ospf-domain-name").fill("窗口一的编辑");
  await page.getByRole("button", { name: /编辑 local 到 edge 的 OSPF 链路/ }).click();
  await page.locator(".ospf-link-advanced > summary").click();
  await page.locator(".ospf-link-advanced").getByLabel("认证密码").fill("typed-in-window-one");
  await other.locator(".ospf-domain-name").fill("窗口二的草稿");
  await other.getByRole("button", { name: "保存草稿", exact: true }).click();
  await expect(other.locator(".ospf-health-grid")).toContainText("草稿已保存，尚未应用");
  await page.getByRole("button", { name: "保存草稿", exact: true }).click();
  await page.getByRole("button", { name: "加载最新版本并对比" }).click();
  const comparison = page.locator(".ospf-conflict-comparison");
  await expect(comparison).toContainText("窗口二的草稿");
  await expect(comparison).toContainText(domain.name);
  await expect(comparison).toContainText("沿用最新生效配置");
  await expect(comparison).toContainText("********");
  await expect(comparison).not.toContainText("typed-in-window-one");
  await page.route("**/api/ospf", route => route.fulfill({ json: { domains: [domain] } }), { times: 1 });
  const retry = page.getByRole("button", { name: "加载最新版本并对比" });
  await retry.click();
  await expect(page.locator(".ospf-conflict-panel")).toContainText("未取得有效库存版本");
  await expect(comparison).toHaveCount(0);
  await retry.click();
  await expect(comparison).toContainText("窗口二的草稿");
  await expect(page.locator(".ospf-conflict-panel")).not.toContainText("未取得有效库存版本");
  await expect(page.locator(".ospf-domain-name")).toHaveValue("窗口一的编辑");
  await comparison.getByRole("button", { name: "保留草稿并重新预检" }).click();
  await expect(page.locator(".ospf-preview-dialog")).toBeVisible();
  expect(writes.map(row => row.draftSavedAt)).toEqual([null, null]);
  expect(previewRequests).toHaveLength(1);
  expect(previewRequests[0]).toMatchObject({
    name: "窗口一的编辑", draftSavedAt: stamp, useActiveCredentials: true, inventoryRevision: 9,
  });
  await other.close();
});

test("离开 OSPF 工作区可取消长时间预检，迟到的结果不会打开应用确认框", async ({ page }) => {
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: { inventoryRevision: 9, domains: [domain], layout: domain.layout, inventory } }));
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["bbtest23"] } }));
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let checks = 0;
  await page.route("**/api/ospf/preview", async route => {
    checks++;
    if (checks === 1) await held;
    await route.fulfill({ headers: reviewHeaders(route), json: reviewedOspfResponse(route) });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  const apply = page.getByRole("button", { name: "保存并应用", exact: true });
  await expect(apply).toBeEnabled();
  try {
    await apply.click();
    await expect.poll(() => checks).toBe(1);
    await page.locator("#sessionWorkspaceTab").click();
    await expect(page.locator("#sessionWorkspace")).toBeVisible();
    await openOspfWorkspace(page);
    await expect(apply).toBeEnabled();
  } finally {
    resume();
  }
  await apply.click();
  await expect(page.locator(".ospf-apply-dialog")).toBeVisible();
  await expect(page.locator(".ospf-preview-dialog")).not.toBeVisible();
  expect(checks).toBe(2);
});

test("OSPF 查询路径切换目标会取消旧查询，保留中途失败前的每一跳", async ({ page }, testInfo) => {
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: { inventoryRevision: 9, domains: [domain], layout: domain.layout, inventory } }));
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", route => route.fulfill({ json: { interfaces: ["bbtest23"] } }));
  const calls: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/nodes/*/route-path?*", async route => {
    const uri = new URL(route.request().url());
    const nodeId = uri.pathname.split("/").at(-2)!;
    const target = uri.searchParams.get("target")!;
    calls.push(`${nodeId}-${target}`);
    if (target === "10.0.0.9") await held;
    if (nodeId === "edge" && target === "10.0.0.8") {
      return route.fulfill({ json: { node: { id: nodeId }, target, routes: [], error: "读取 BIRD 失败", reachable: false } });
    }
    const via = nodeId === "local" || target === "10.0.0.6" ? "bbtest23" : nodeId === "edge" ? "bbtest24" : null;
    return route.fulfill({ json: {
      node: { id: nodeId }, target, reachable: true, error: null,
      routes: [{ prefix: `${target}/32`, summary: via ? "unicast" : "dev lo", details: "",
        nextHops: via ? [{ address: "192.0.2.2", interface: via }] : [{ address: null, interface: "lo" }] }],
    } });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  await expect(page.locator(".ospf-link")).toHaveCount(2);
  await page.getByRole("button", { name: "查询路径", exact: true }).click();
  const dialog = page.locator(".ospf-path-dialog");
  const start = dialog.locator("select");
  const target = dialog.locator("input");
  const send = dialog.locator("button[type=submit]");
  await start.selectOption("local");
  await target.fill("10.0.0.9");
  await send.click();
  await expect.poll(() => calls).toContain("local-10.0.0.9");
  try {
    await target.fill("10.0.0.8");
    await expect(send).toBeEnabled({ timeout: 3000 });
    await send.click();
    await expect(dialog.locator(".ospf-path-error")).toContainText("读取 BIRD 失败");
    await expect(dialog.locator(".ospf-path-step-list li")).toHaveCount(1);
    await expect(dialog.locator(".ospf-path-arrow")).toHaveCount(1);
  } finally {
    release();
  }
  await target.fill("10.0.0.7");
  await expect(dialog.locator(".ospf-path-error")).toHaveCount(0);
  await expect(dialog.locator(".ospf-path-step-list")).toHaveCount(0);
  await send.click();
  await expect(dialog.locator(".ospf-path-step-list li")).toHaveCount(3);
  await expect(dialog.locator(".ospf-path-arrow")).toHaveCount(2);
  await expect(dialog.locator(".ospf-path-node.active")).toHaveCount(3);
  await expect(dialog).not.toContainText("10.0.0.9");
  expect(calls).not.toContain("edge-10.0.0.9");
  await expect.poll(() => dialog.locator(".ospf-path-viewport").evaluate(view => {
    const frame = view.getBoundingClientRect();
    return [...view.querySelectorAll(".ospf-path-node")].every(card => {
      const box = card.getBoundingClientRect();
      return box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom;
    });
  })).toBe(true);
  const viewport = dialog.locator(".ospf-path-viewport");
  await viewport.scrollIntoViewIfNeeded();
  expect(await viewport.evaluate(view => {
    const frame = view.getBoundingClientRect();
    const toolbar = view.parentElement!.querySelector(".ospf-path-viewport-tools")!.getBoundingClientRect();
    const legend = view.parentElement!.querySelector(".ospf-path-legend")!.getBoundingClientRect();
    return toolbar.bottom <= frame.top && legend.top >= frame.bottom;
  })).toBe(true);
  await dialog.locator(".ospf-path-topology").screenshot({ path: testInfo.outputPath("ospf-route-path.png") });
  const zoom = dialog.locator(".ospf-path-viewport-tools span");
  const scale = Number.parseInt(await zoom.innerText(), 10);
  await dialog.getByRole("button", { name: "放大路径拓扑" }).click();
  await expect(zoom).toHaveText(`${scale + 10}%`);
  await dialog.getByRole("button", { name: "重置路径拓扑视口" }).click();
  await expect(zoom).toHaveText(`${scale}%`);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await target.fill("10.0.0.6");
  await send.click();
  await expect(dialog.locator(".ospf-path-error")).toContainText("形成环路");
  await expect(dialog.locator(".ospf-path-link.active")).toHaveCount(1);
  await expect(dialog.locator(".ospf-path-arrow")).toHaveCount(2);
  await expect(dialog.locator(".wire-trace")).toHaveCount(0);
  await start.selectOption("edge");
  await expect(dialog.locator(".ospf-path-step-list")).toHaveCount(0);
  await dialog.getByRole("button", { name: "关闭 OSPF 路径查询" }).click();
  await expect(dialog).not.toBeVisible();
});

test("OSPF 只查询编辑中的端点，慢速接口发现保留手动输入，双栈邻居按链路合并", async ({ page }) => {
  const calls: string[] = [];
  const local = Promise.withResolvers<void>();
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: { inventoryRevision: 9, domains: [domain], layout: domain.layout, inventory } }));
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await page.route("**/api/nodes/*/interfaces", async route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!;
    calls.push(id);
    if (id === "local") await local.promise;
    await route.fulfill({ json: { interfaces: [id + "0", id + "0", "invalid name"] } });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  await expect(page.locator(".ospf-runtime .runtime-summary-card strong").first()).toHaveText("2");
  expect(calls).toEqual([]);

  const fields = page.locator(".ospf-link-endpoints");
  try {
    await page.getByRole("button", { name: /编辑 local 到 edge 的 OSPF 链路/ }).click();
    await expect(fields.locator("select")).toContainText("edge0");
    await expect(fields.locator("select")).not.toContainText("invalid name");
    const manual = fields.locator("input");
    await manual.fill("manual0");
    const loaded = page.waitForResponse(response => response.url().endsWith("/api/nodes/local/interfaces"));
    local.resolve();
    await loaded;
    await expect(manual).toBeFocused();
    await expect(manual).toHaveValue("manual0");
    await manual.blur();
    const first = fields.locator("select").first();
    await expect(first).toHaveValue("manual0");
    await expect(first).toContainText("local0");
    await expect(first).not.toContainText("edge0");
    await expect(first.locator('option[value="local0"]')).toHaveCount(1);
    await expect(fields).toContainText("手动指定或回退输入");
    await first.selectOption("local0");
    await expect(fields.locator("div").first()).toContainText("已自动发现");
    expect([...calls].sort()).toEqual(["edge", "local"]);
    await page.getByRole("button", { name: /编辑 edge 到 core 的 OSPF 链路/ }).click();
    await expect(fields.locator("select").last()).toContainText("core0");
    expect([...calls].sort()).toEqual(["core", "edge", "local"]);
  } finally {
    local.resolve();
  }
});

test("OSPF 切域保留待确认和保存失败的位置，重试只发送拖动过的节点", async ({ page }) => {
  const other = { ...structuredClone(domain), id: "second_domain", name: "Other OSPF" };
  const patches: { layout: Record<string, { x: number; y: number }> }[] = [];
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/dashboard*", route => route.fulfill({ json: dashboardPayload() }));
  await page.route("**/api/ospf", route => route.fulfill({ json: { inventoryRevision: 9, domains: [domain, other], layout: domain.layout, inventory } }));
  await page.route("**/api/ospf/*/runtime", route => route.fulfill({ json: runtime }));
  await page.route("**/api/ospf/layout", async route => {
    const payload = route.request().postDataJSON();
    patches.push(payload);
    if (patches.length === 1) {
      await held;
      return route.fulfill({ status: 503, json: { error: "保存位置失败" } });
    }
    return route.fulfill({ json: { ...payload, inventoryRevision: 1 } });
  });
  await authenticate(page);
  await openOspfWorkspace(page);
  const picker = page.locator(".ospf-domain-picker select");
  await expect(picker).toHaveValue(domain.id);
  const canvas = page.locator(".ospf-topology-canvas");
  await canvas.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
  const node = canvas.locator('.ospf-topology-node[data-topology-node="local"]');
  const position = () => node.evaluate(el => {
    if (!(el instanceof HTMLButtonElement)) throw new Error("节点卡片不是可操作按钮");
    return { x: el.offsetLeft, y: el.offsetTop };
  });
  const start = await position();
  const card = await node.boundingBox();
  if (!card) throw new Error("OSPF 卡片不可见");
  const x = card.x + card.width / 2;
  const y = card.y + card.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 32, y + 24, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => patches.length).toBe(1);
  const moved = await position();
  expect(Math.abs(moved.x - start.x)).toBeGreaterThan(5);
  expect(Math.abs(moved.y - start.y)).toBeGreaterThan(5);
  try {
    await picker.selectOption(other.id);
    await expect(picker).toHaveValue(other.id);
    const waiting = await position();
    expect(Math.abs(waiting.x - moved.x)).toBeLessThan(2);
    expect(Math.abs(waiting.y - moved.y)).toBeLessThan(2);
  } finally {
    release();
  }
  const retry = page.getByRole("button", { name: "重试保存位置" });
  await expect(retry).toBeVisible();
  await picker.selectOption(domain.id);
  await expect(picker).toHaveValue(domain.id);
  const failed = await position();
  expect(Math.abs(failed.x - moved.x)).toBeLessThan(2);
  expect(Math.abs(failed.y - moved.y)).toBeLessThan(2);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect.poll(() => patches.length).toBe(2);
  expect(patches[0]).toEqual({ layout: { local: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }) } });
  expect(patches[1]).toEqual(patches[0]);
});
