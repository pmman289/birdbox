import { reviewHeaders, deploymentReport, scopeNodes } from "./review-fixtures";
import { expect, test, type Page } from "@playwright/test";
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });
import type { PipeProtocol } from "../../packages/contracts/src/inventory";
async function authenticate(page: Page) {
  await page.goto("/"); const title = page.locator("#authTitle"); await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  await page.locator("#authPassword").fill("playwright-admin-password");
  if (await title.textContent() === "设置管理密码") await page.locator("#authConfirmation").fill("playwright-admin-password");
  await page.locator("#authSubmitButton").click(); await expect(page.locator("#appMain")).toBeVisible();
}
async function fixture(page: Page) {
  let pipes: PipeProtocol[] = [], fail = false, lost = false, revision = 7; const writes: Array<{ method: string; body: any }> = [];
  await page.route("**/api/dashboard**", async route => { const response = await route.fetch(); const data = await response.json(); data.inventoryRevision = revision; data.inventory.pipeProtocols = pipes; data.pipeProtocols = pipes; await route.fulfill({ response, json: data }); });
  await page.route(/\/api\/pipes(?:[/?].*)?$/, async route => {
    const url = new URL(route.request().url()), method = route.request().method();
    if (url.pathname.endsWith("/tables")) return route.fulfill({ json: { tables: ["local", "edge"].flatMap(nodeId => [{ nodeId, name: "master4", family: "ipv4" }, { nodeId, name: "master6", family: "ipv6" }]) } });
    if (url.pathname.endsWith("/preview")) {
      const body = route.request().postDataJSON();
      const all = scopeNodes.map(node => node.id);
      const old = pipes.find(item => item.id === body.id);
      const targets = body.nodeIds ?? all;
      const affected = new Set<string>([...(old ? old.nodeIds ?? all : []), ...targets]);
      return route.fulfill({ headers: reviewHeaders(route), json: {
        valid: true, previewId: "reviewed-pipe", candidateHash: "reviewed-hash", inventoryRevision: revision,
        resource: { ...body, id: body.id ?? "saved_pipe" },
        configs: [...affected].map(nodeId => ({
          nodeId, config: `protocol pipe ${body.name} { table ${body.table.name}; peer table ${body.peerTable.name}; }`,
          diff: `${targets.includes(nodeId) ? "+" : "-"} protocol pipe ${body.name}`,
          validation: { ok: true, stdout: "Syntax OK", stderr: "" },
        })),
      } });
    }
    if (url.pathname.endsWith("/runtime")) return route.fulfill({ json: { resourceId: "saved_pipe", lastCheckedAt: new Date().toISOString(), nodes: [{ nodeId: "local", ok: true, state: "up", primary: { table: "master4", imported: 0, exported: 1 }, peer: { table: "peer4", imported: null, exported: null }, raw: "Pipe up" }, { nodeId: "edge", ok: false, state: "error", error: "Agent offline", primary: { imported: null, exported: null }, peer: {} }] } });
    if (url.pathname.endsWith("/routes")) return route.fulfill({ json: { resourceId: "saved_pipe", nodeId: url.searchParams.get("nodeId"), side: url.searchParams.get("side"), family: "ipv4", table: url.searchParams.get("side") === "peer" ? "peer4" : "master4", routes: [{ prefix: "198.51.100.0/24", summary: "blackhole [original_static 00:00] * (200)", details: "Type: static univ\nBGP.local_pref: 177" }], truncated: true, limit: 200 } });
    if (method === "DELETE") { pipes = []; writes.push({ method, body: route.request().postDataJSON() }); revision++; return route.fulfill({ json: { inventoryRevision: revision, inventory: { pipeProtocols: [] }, deployment: deploymentReport() } }); }
    const body = route.request().postDataJSON(); writes.push({ method, body });
    if (fail) return route.fulfill({ status: 422, json: { error: "节点预检失败，未应用" } });
    revision++;
    const saved = { ...body, id: "saved_pipe" };
    for (const key of ["previewId", "candidateHash", "inventoryRevision", "mode"]) delete saved[key];
    pipes = [saved];
    if (lost) { lost = false; return route.abort("connectionreset"); }
    return route.fulfill({ json: { inventoryRevision: revision, resource: pipes[0], inventory: { pipeProtocols: pipes }, deployment: deploymentReport(pipes[0]?.nodeIds ?? ["local", "edge"]) } });
  });
  await authenticate(page); await page.locator("#resourceWorkspaceTab").click(); await page.locator("#resourcePipesTab").click();
  return { writes, setFail(value: boolean) { fail = value; }, loseNext() { lost = true; } };
}
test("Pipe CRUD, independent direction policies, preflight failure retains draft, runtime routes", async ({ page }) => {
  const h = await fixture(page);
  await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click(); const dialog = page.locator("#pipeDialog");
  await expect(dialog).toBeVisible(); await expect(page.locator("#pipeTable")).toHaveValue("master4"); await expect(dialog.locator('input[value="local"]')).toBeChecked();
  await page.locator("#pipeLabel").fill("测试传递"); await page.locator("#pipePeerTable").fill("peer4");
  await expect(dialog.locator("details[open]")).toHaveCount(0);
  const imports = dialog.locator(".pipe-policy").nth(1); await imports.locator("summary").click();
  await imports.locator(".policy-form-fields select").selectOption("all");
  const exports = dialog.locator(".pipe-policy").nth(0); await exports.locator("summary").click(); await exports.locator(".policy-form-fields select").selectOption("none");
  await dialog.getByRole("button", { name: "预检配置", exact: true }).click(); await expect(page.locator("#pipePreview")).toContainText("预检通过");
  await page.locator("#pipeName").fill("test_pipe"); await expect(page.locator("#pipePreview")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "保存并应用" })).toBeDisabled();
  await page.locator("#pipeName").press("Enter");
  await expect(page.locator("#pipePreview")).toContainText("+ protocol pipe test_pipe");
  expect(h.writes).toHaveLength(0);
  h.setFail(true); await dialog.getByRole("button", { name: "保存并应用", exact: true }).click(); await expect(dialog.getByRole("alert")).toContainText("节点预检失败"); await expect(page.locator("#pipeLabel")).toHaveValue("测试传递");
  h.setFail(false);
  await dialog.getByRole("button", { name: "预检配置", exact: true }).click();
  await dialog.getByRole("button", { name: "保存并应用", exact: true }).click(); await expect(dialog).not.toBeVisible();
  expect(h.writes.at(-1)?.body).toMatchObject({ mode: "apply", previewId: "reviewed-pipe", candidateHash: "reviewed-hash", inventoryRevision: 7 });
  expect(h.writes.at(-1)?.body.exportPolicy.formAction).toBe("none"); expect(h.writes.at(-1)?.body.importPolicy.formAction).toBe("all");
  await page.getByRole("button", { name: "查看 Pipe test_pipe 运行态" }).click();
  const runtime = page.locator("#pipeRuntimeDialog"); await expect(runtime).toContainText("运行中"); await expect(runtime).toContainText("Agent offline");
  await expect(runtime).toContainText("original_static"); await runtime.getByLabel("路由表侧").selectOption("peer"); await expect(runtime).toContainText("peer4 · 1 条（已截断");
  await runtime.getByText("198.51.100.0/24", { exact: true }).click(); await expect(runtime).toContainText("BGP.local_pref: 177");
  await runtime.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: "编辑 Pipe test_pipe", exact: true }).click(); await expect(page.locator("#pipeLabel")).toHaveValue("测试传递");
  await page.locator("#pipeFamily").selectOption("ipv6"); await expect(page.locator("#pipeTable")).toHaveValue("master6");
  page.once("dialog", d => d.accept()); await dialog.getByRole("button", { name: "删除 Pipe", exact: true }).click(); await expect(dialog).not.toBeVisible(); await expect(page.locator("#managementPipeRows")).toContainText("尚无 Pipe");
  expect(h.writes.at(-1)).toEqual({ method: "DELETE", body: { inventoryRevision: 8 } });
  // New after edit must not retain the old editing ID in preview payload.
  await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click(); await page.locator("#pipeLabel").fill("新资源"); await page.locator("#pipePeerTable").fill("new_peer");
  const request = page.waitForRequest(r => r.url().endsWith("/api/pipes/preview")); await dialog.getByRole("button", { name: "预检配置", exact: true }).click(); expect((await request).postDataJSON().id).toBeUndefined();
});
for (const width of [375, 390, 430]) test(`Pipe editor and expanded policies fit ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 }); await fixture(page); await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click();
  const dialog = page.locator("#pipeDialog"); await dialog.locator(".pipe-policy summary").first().click();
  await expect(dialog).toBeVisible();
  const overflow = await dialog.evaluate(element => ({ scroll: element.scrollWidth, width: element.clientWidth })); expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
  await expect(dialog.getByRole("button", { name: "保存并应用" })).toBeInViewport();
});
test("Pipe preview responses cannot overwrite changed drafts", async ({ page }) => {
  await fixture(page); let release!: () => void; const barrier = new Promise<void>(resolve => release = resolve);
  await page.route("**/api/pipes/preview", async route => { await barrier; await route.fulfill({ headers: reviewHeaders(route), json: { valid: true, configs: [{ nodeId: "local", config: "STALE_CONFIG", validation: { ok: true } }] } }); });
  try {
    await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click(); await page.locator("#pipeLabel").fill("预览草稿"); await page.locator("#pipePeerTable").fill("peer4");
    const request = page.waitForRequest(r => r.url().endsWith("/api/pipes/preview")); await page.locator("#pipeDialog").getByRole("button", { name: "预检配置", exact: true }).click(); await request;
    await page.locator("#pipePeerTable").fill("changed_peer"); release(); await expect(page.locator("#pipePreview")).toHaveCount(0); await expect(page.locator("#pipePeerTable")).toHaveValue("changed_peer");
  } finally { release(); await page.unrouteAll({ behavior: "ignoreErrors" }); }
});

test("Pipe route errors and stale data stay isolated when switching nodes and tables", async ({ page }) => {
  await fixture(page);
  await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click();
  await page.locator("#pipeLabel").fill("路由隔离"); await page.locator("#pipePeerTable").fill("peer4");
  await page.locator("#pipeScope").selectOption({ label: "所有节点（含后续新增）" });
  await page.locator("#pipeDialog").getByRole("button", { name: "预检配置" }).click();
  await page.locator("#pipeDialog").getByRole("button", { name: "保存并应用", exact: true }).click(); await expect(page.locator("#pipeDialog")).not.toBeVisible();
  let release!: () => void; const barrier = new Promise<void>(resolve => release = resolve);
  await page.route("**/api/pipes/*/routes?**", async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("side") === "primary" && url.searchParams.get("nodeId") === "local") {
      await barrier; await route.fulfill({ json: { table: "master4", routes: [{ prefix: "192.0.2.0/24", summary: "STALE_ROUTE", details: "" }], truncated: false } });
    } else if (url.searchParams.get("nodeId") === "edge") {
      await route.fulfill({ status: 502, json: { error: "该节点暂时离线" } });
    } else { await route.fulfill({ json: { table: "peer4", routes: [{ prefix: "198.51.100.0/24", summary: "CURRENT_ROUTE", details: "" }], truncated: false } }); }
  });
  try {
    const request = page.waitForRequest(r => r.url().includes("/routes?"));
    await page.getByRole("button", { name: "查看 Pipe birdbox_pipe 运行态" }).click(); await request;
    const runtime = page.locator("#pipeRuntimeDialog");
    await runtime.getByLabel("路由表侧").selectOption("peer"); await expect(runtime).toContainText("CURRENT_ROUTE"); release();
    await expect(runtime).not.toContainText("STALE_ROUTE");
    await runtime.getByLabel("路由节点").selectOption("edge"); await expect(runtime).toContainText("该节点暂时离线"); await expect(runtime).not.toContainText("CURRENT_ROUTE");
    await runtime.getByLabel("路由节点").selectOption("local"); await expect(runtime).toContainText("CURRENT_ROUTE"); await expect(runtime).not.toContainText("该节点暂时离线");
  } finally { release(); await page.unrouteAll({ behavior: "ignoreErrors" }); }
});

test("Pipe reconciles a lost create acknowledgement by ID before the next edit", async ({ page }) => {
  const h = await fixture(page);
  const dialog = page.locator("#pipeDialog");
  await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click();
  await page.locator("#pipeLabel").fill("已保存的草稿");
  await page.locator("#pipePeerTable").fill("peer4");
  h.loseNext();
  const save = dialog.getByRole("button", { name: "保存并应用", exact: true });
  await dialog.getByRole("button", { name: "预检配置" }).click();
  await save.click();
  const compare = dialog.getByRole("region", { name: "库存冲突对比" });
  await expect(compare).toBeVisible();
  await expect(save).toBeDisabled();
  await compare.getByRole("button", { name: "加载最新版本并对比" }).click();
  await expect(compare).toContainText("已保存的草稿");
  await compare.getByRole("button", { name: "保留草稿，重新预检" }).click();
  await expect(dialog.locator("#pipePreview")).toContainText("预检通过");
  await expect(page.locator("#pipeLabel")).toHaveValue("已保存的草稿");
  await page.locator("#pipeLabel").fill("新修改");
  await dialog.getByRole("button", { name: "预检配置" }).click();
  await save.click();
  await expect(dialog).not.toBeVisible();
  expect(h.writes.map(item => item.method)).toEqual(["POST", "PUT"]);
  expect(h.writes.at(-1)?.body).toMatchObject({ inventoryRevision: 8, id: "saved_pipe", label: "新修改" });
});

test("Pipe runtime retries preserve status, local route filters never requery and editing returns to the same resource", async ({ page }) => {
  const h = await fixture(page);
  await page.getByRole("button", { name: "+ 添加 Pipe", exact: true }).click();
  const editor = page.locator("#pipeDialog");
  await page.locator("#pipeLabel").fill("业务表");
  await page.locator("#pipePeerTable").fill("branch4");
  await editor.getByRole("button", { name: "预检配置" }).click();
  await editor.getByRole("button", { name: "保存并应用", exact: true }).click();
  await expect(editor).not.toBeVisible();
  let queries = 0;
  page.on("request", request => { if (request.url().includes("/api/pipes/saved_pipe/routes")) queries++; });
  await page.getByRole("button", { name: "查看 Pipe birdbox_pipe 运行态" }).click();
  const drawer = page.locator("#pipeRuntimeDialog");
  await expect(drawer).toContainText("运行中");
  await expect(drawer).toContainText("198.51.100.0/24");
  await drawer.getByLabel("筛选已读取的路由").fill("不存在");
  await expect(drawer).toContainText("本次结果中没有匹配项");
  await drawer.getByLabel("筛选已读取的路由").fill("original_STATIC 177");
  await expect(drawer).toContainText("198.51.100.0/24");
  expect(queries).toBe(1);
  await page.route("**/api/pipes/*/runtime", route => route.fulfill({ status: 502, json: { error: "检查暂时失败" } }), { times: 1 });
  await drawer.getByRole("button", { name: "刷新协议状态", exact: true }).click();
  await expect(drawer).toContainText("下方保留上次结果");
  await expect(drawer).toContainText("运行中");
  await drawer.getByRole("button", { name: "刷新协议状态", exact: true }).click();
  await expect(drawer).not.toContainText("下方保留上次结果");
  await drawer.getByRole("button", { name: "编辑配置", exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(page.locator("#pipePeerTable")).toHaveValue("branch4");
  expect(h.writes).toHaveLength(1);
});
