import { reviewHeaders, manualTask, ruleChanges, scopeNodes } from "./review-fixtures";
import { expect, test, type Page, type Route } from "@playwright/test";
import type { DashboardResponse, NodeMutationResponse, ResourceDeleteResponse, SourcePolicyManualPlan } from "../../packages/contracts/src/api";
import type { Inventory, ManagedNode, SourcePolicyEgress } from "../../packages/contracts/src/inventory";

test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.request.post('/api/auth/logout'); });

// Use the same inventory for a mocked commit and every subsequent read.
async function inventoryFixture(page: Page, revision = 1, prepare?: (inventory: Inventory) => void) {
  let inventory: Inventory;
  const state = {
    revision,
    unavailable: false,
    get inventory() { return inventory; },
    commit(nodeIds: string[] = []): ResourceDeleteResponse {
      const nodes = inventory.nodes.filter(node => nodeIds.includes(node.id)).map(({ id, name }) => ({ id, name }));
      const sessions = inventory.sessions.filter(item => nodeIds.includes(item.nodeId))
        .map(({ id, nodeId, protocolName }) => ({ id, nodeId, protocolName }));
      return {
        inventory, inventoryRevision: ++state.revision, events: [],
        deployment: { applied: true, nodeIds, nodes, sessions },
      };
    },
    saveNode(route: Route) {
      const { inventoryRevision, resync, onboardingPreviewId, ...draft } = route.request().postDataJSON();
      const node: ManagedNode = { ...draft, kind: "managed-node", sshIdentity: draft.transport === "agent" ? "default" : draft.sshIdentity };
      inventory.nodes = [...inventory.nodes.filter(item => item.id !== node.id), node];
      const json: NodeMutationResponse = { node, ...state.commit([node.id]) };
      return route.fulfill({ status: route.request().method() === "POST" ? 201 : 200, json });
    },
  };
  await page.route("**/api/dashboard**", async route => {
    if (state.unavailable) return route.fulfill({ status: 503, json: { error: "列表暂时不可用" } });
    const response = await route.fetch();
    const dashboard: DashboardResponse = await response.json();
    if (!inventory) {
      inventory = dashboard.inventory;
      prepare?.(inventory);
    }
    await route.fulfill({ response, json: { ...dashboard, inventory, inventoryRevision: state.revision } });
  });
  return state;
}

async function authenticate(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  const title = page.locator("#authTitle");
  await expect(title).toHaveText(/^(设置管理密码|登录 Birdbox)$/);
  const password = "playwright-admin-password";
  await page.locator("#authPassword").fill(password);
  if (await title.textContent() === "设置管理密码") await page.locator("#authConfirmation").fill(password);
  await page.locator("#authSubmitButton").click();
  await expect(page.locator("#appMain")).toBeVisible();
}

for (const transport of ["agent", "ssh"]) {
  test(`已有 ${transport} 节点可离线生成重新安装脚本并保留编辑草稿`, async ({ page }) => {
    const writes: string[] = [];
    let generations = 0;
    let confirmations = 0;
    page.on("dialog", (dialog) => { confirmations += 1; return dialog.dismiss(); });
    await page.route("**/api/dashboard**", async (route) => {
      const response = await route.fetch();
      const dashboard = await response.json();
      const node = dashboard.inventory.nodes.find((item: { id: string }) => item.id === "edge");
      Object.assign(node, { transport, sshIdentity: "managed", deploymentMode: "include" });
      await route.fulfill({ response, json: dashboard });
    });
    await page.route("**/api/agent/status", (route) => route.fulfill({ json: { agents: [] } }));
    await page.route("**/api/nodes/edge/reinstall-script", (route) => {
      generations += 1;
      expect(route.request().postDataJSON()).toEqual({ inventoryRevision: expect.any(Number) });
      if (generations === 1) return route.fulfill({ status: 503, json: { error: "脚本服务暂不可用" } });
      return route.fulfill({ json: {
        nodeId: "edge", script: "#!/bin/sh\n# reinstall edge with saved paths", includeLine: 'include "/etc/birdbox/generated.conf";',
        setupScriptUrl: "https://controller.example/api/nodes/setup-script/reinstall_token", publicKey: "", rpkiRequirements: [],
      } });
    });
    page.on("request", (request) => {
      if (["POST", "PUT", "DELETE"].includes(request.method()) && /\/api\/nodes(?:\/edge)?$/.test(new URL(request.url()).pathname)) writes.push(request.url());
    });
    await authenticate(page);
    await page.locator("#resourceWorkspaceTab").click();
    await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
    const panel = page.locator("#nodeOnboardingPanel");
    await expect(panel).toContainText("重新安装");
    await expect(panel).toContainText("配置均会保留");
    await page.locator("#nodeEditorName").fill("尚未保存的节点名称");
    const generate = page.locator("#reinstallNodeButton");
    await generate.click();
    await expect(page.locator("#toastRegion")).toContainText("脚本服务暂不可用");
    await expect(generate).toBeEnabled();
    await generate.click();
    await expect(page.locator("#nodeSetupScript")).toContainText("reinstall edge with saved paths");
    await expect(page.locator("#nodeSetupCommand")).toContainText("https://controller.example/api/nodes/setup-script/reinstall_token");
    await expect(page.locator("#copyNodeSetupButton")).toBeVisible();
    await expect(page.locator("#copyNodeSetupCommandButton")).toBeVisible();
    await expect(page.locator("#nodeEditorName")).toHaveValue("尚未保存的节点名称");
    expect(writes).toEqual([]);
    expect(confirmations).toBe(0);
    await page.locator('#nodeDialog [data-close="nodeDialog"]').click();
    await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
    await expect(page.locator("#nodeSetupGuide")).toHaveCount(0);
  });
}

test("源地址出口保存后继续编辑保留分配，删除结果不被旧预览覆盖", async ({ page }) => {
  test.setTimeout(75_000);
  let resource: SourcePolicyEgress | null = null;
  const state = await inventoryFixture(page);
  page.on('dialog', d => d.accept());
  const writes: Array<{ method: string; path: string; body: Record<string, any> }> = [];
  let holdPreview = false;
  let heldPreviews = 0;
  let releasePreview!: () => void;
  const previewBarrier = new Promise<void>((resolve) => { releasePreview = resolve; });
  const plan = (birdConfig: string, operation: SourcePolicyManualPlan["operation"]): SourcePolicyManualPlan => ({
    operation, resourceId: "e2e_saved_source_policy", resourceLabel: "E2E 出口",
    nodeId: "local", nodeName: "E2E Router", platform: "linux", birdConfig,
    rules: [], removeRules: [], gatewayRules: [], removeGatewayRules: [],
    managedRules: [], removeManagedRules: [], applyScript: null, cleanupScript: birdConfig,
    systemdUnit: null, systemdInstallScript: null, instructions: [],
    management: "local", upgradeRequired: false, warning: null,
  });
  await page.route(/\/api\/source-policies(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
    const { revision } = state;
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path.endsWith('/editor-context')) return route.fulfill({ json: { scopeNodes, resource, inventoryRevision: revision } });
    if (path.endsWith("/preview")) {
      if (holdPreview) {
        heldPreviews += 1;
        await previewBarrier;
      }
      const body = route.request().postDataJSON();
      const candidate = { ...body, id: 'e2e_saved_source_policy', rulePriorityBase: 10000, groups: body.groups.map((g: any) => ({ ...g, id: 'e2e_saved_gateway', kernelTable: 50001, ruleSlot: 0 })) };
      await route.fulfill({ headers: reviewHeaders(route), json: {
        resource: candidate, ruleChanges: ruleChanges(candidate.id), inventoryRevision: revision, manualPlans: [plan("旧草稿预览", body.id ? "update" : "create")],
        ...(body.mode === 'plan' ? {} : { valid: true, previewId: 'reviewed', candidateHash: 'candidate', configs: [
          { nodeId: 'local', config: 'candidate', diff: '+ candidate', validation: { ok: true, stdout: '', stderr: '' } },
        ] }),
      } });
      return;
    }
    const body = method === "DELETE" ? {} : route.request().postDataJSON();
    writes.push({ method, path, body });
    if (method === "DELETE") {
      resource = null;
      state.inventory.sourcePolicies = [];
      await route.fulfill({ json: { ...state.commit(["local"]), manualPlans: [plan("已删除后的规则清理", "delete")],
        manualTasks: [manualTask("e2e_saved_source_policy", "E2E 更新出口", "delete", state.revision)] } });
      return;
    }
    resource = {
      ...body, id: "e2e_saved_source_policy", rulePriorityBase: 10000,
      groups: body.groups.map((group: Record<string, unknown>) => ({
        ...group, id: "e2e_saved_gateway", kernelTable: 50001, ruleSlot: 0,
      })),
    } as SourcePolicyEgress;
    state.inventory.sourcePolicies = [resource];
    await route.fulfill({ json: {
      resource, ...state.commit(["local"]),
      manualTasks: [manualTask(resource.id, resource.label, method === "POST" ? "create" : "update", state.revision)],
      manualPlans: [plan("已保存的配置", method === "POST" ? "create" : "update")],
    } });
  });
  try {
    await authenticate(page);
    await page.locator("#resourceWorkspaceTab").click();
    await page.locator("#resourceSourcePoliciesTab").click();
    await page.locator("#resource-sourcePolicies .primary-button").click();
    const dialog = page.locator("#sourcePolicyDialog");
    await page.locator("#sourcePolicyLabel").fill("E2E 出口");
    await page.locator("#sourcePolicyGroup0").fill("172.20.177.36");
    await page.locator("#sourcePolicySource0_0").fill("198.51.100.10/32");
    await page.locator('label[for="sourcePolicyCopyInternal"]').click();
    await expect(page.locator("#sourcePolicyCopyInternal")).not.toBeChecked();
    await expect(dialog).toContainText("旧草稿预览");
    const save = dialog.getByRole("button", { name: "预检并查看变更", exact: true });
    await save.click();
    await expect(page.locator('#sourcePolicyPreflight')).toBeVisible();
    expect(writes).toHaveLength(0);
    await dialog.getByRole('button', { name: '确认应用', exact: true }).click();
    await expect(page.locator("#sourcePolicyDialogTitle")).toHaveText("编辑源地址出口映射");
    await expect(page.locator("#sourcePolicyKernelTable0")).toHaveValue("50001");
    await expect(save).toBeEnabled();
    await page.locator("#sourcePolicyLabel").fill("E2E 更新出口");
    await save.click();
    await expect(page.locator('#sourcePolicyPreflight')).toBeVisible();
    await dialog.getByRole('button', { name: '确认应用', exact: true }).click();
    await expect(save).toBeEnabled();
    expect(writes.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "POST", path: "/api/source-policies" },
      { method: "PUT", path: "/api/source-policies/e2e_saved_source_policy" },
    ]);
    expect(writes[1]?.body.groups[0]).toMatchObject({ id: "e2e_saved_gateway", kernelTable: 50001 });

    holdPreview = true;
    await page.locator("#sourcePolicyLabel").fill("等待预览时删除");
    await expect.poll(() => heldPreviews).toBeGreaterThan(0);
    await dialog.getByRole("button", { name: "删除映射集" }).click();
    await expect(page.locator("#sourcePolicyDialogTitle")).toHaveText("系统规则清理");
    releasePreview();
    await expect(dialog).toContainText("提交时有 1 项待手工处理");
    await expect(dialog).toContainText("请核对手工清理和持久化配置");
    await expect(dialog.getByRole("button", { name: "查看手工规则任务" })).toBeVisible();
    await expect(dialog).not.toContainText("已删除后的规则清理");
    await expect(dialog).not.toContainText("旧草稿预览");
  } finally {
    releasePreview();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("Vue 资源编辑器保留完整功能、错误定位和无重叠布局", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/api/dashboard**", async (route) => {
    const response = await route.fetch();
    const dashboard = await response.json();
    dashboard.inventory.rpki = [
      {
        id: "e2e_global_roa",
        nodeIds: null,
        label: "E2E 全局 ROA",
        name: "e2e_global_roa",
        enabled: true,
        sourceType: "file",
        roa4Table: "E2E_ROA4",
        roa6Table: "E2E_ROA6",
        file4: "/etc/bird/e2e-roa4.conf",
        file6: "/etc/bird/e2e-roa6.conf",
      },
      {
        id: "e2e_global_rtr",
        nodeIds: null,
        label: "E2E 全局 RTR",
        name: "e2e_global_rtr",
        enabled: true,
        sourceType: "server",
        roa4Table: "E2E_RTR4",
        roa6Table: null,
        remote: "rpki.example",
        port: 323,
        transport: "tcp",
        authentication: "none",
      },
    ];
    dashboard.inventory.sourcePolicies = [{
      id: "e2e_global_source_policy",
      nodeIds: null,
      label: "E2E 全局出口",
      enabled: true,
      groups: [{ id: "gateway", egressAddress: "172.20.177.36", sources: ["198.51.100.1/32"], kernelTable: 200, ruleSlot: 0 }],
      rulePriorityBase: 10000,
      copyInternalRoutes: false,
      internalDefineIds: [],
    }];
    await route.fulfill({ response, json: dashboard });
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();

  await page.locator("#resource-nodes .primary-button").click();
  const rpkiWarning = page.locator("#nodeGlobalRpkiWarning");
  await expect(rpkiWarning).toBeVisible();
  await expect(rpkiWarning).toContainText("E2E 全局 ROA");
  await expect(rpkiWarning).toContainText("/etc/bird/e2e-roa4.conf");
  await expect(rpkiWarning).toContainText("先将 ROA 文件同步到上述路径");
  await expect(rpkiWarning).toContainText("E2E 全局 RTR");
  await expect(rpkiWarning).toContainText("rpki.example:323");
  await expect(rpkiWarning).toContainText("确认新节点可访问该 RPKI-RTR 地址和端口");
  await expect(rpkiWarning).toContainText("把作用域改为指定节点");
  await expect(page.locator("#nodeGlobalSourcePolicyWarning")).toContainText("E2E 全局出口");
  await expect(page.locator("#nodeGlobalSourcePolicyWarning")).toContainText("自动下发这些 BIRD 映射和系统 ip rule");
  await expect(page.locator("#nodeGlobalSourcePolicyWarning")).toContainText("请先升级该节点为 Agent");
  await expect(page.locator("#nodeGlobalSourcePolicyWarning")).toContainText("旧节点不会被自动执行规则");
  await page.locator("#nodeEditorName").fill("E2E Agent Router");
  await expect(page.locator("#nodeEditorSshHost")).toHaveCount(0);
  await page.locator("#nodeEditorRouterId").fill("192.0.2.10");
  await page.getByText("OpenWrt", { exact: true }).click();
  await expect(page.locator("#nodeEditorMainConfigPath")).toHaveValue("/etc/bird.conf");
  await expect(page.locator("#nodeEditorGeneratedConfigPath")).toHaveValue("/etc/birdbox/generated.conf");
  await expect(page.locator("#nodeEditorSocketPath")).toHaveValue("/var/run/bird.ctl");
  await page.locator("#generateNodeSetupButton").click();
  await expect(page.locator("#nodeSetupGuide")).toBeVisible();
  await expect(page.locator("#nodeSetupScript")).toContainText("birdbox");
  await expect(page.locator("#nodeSetupScript")).toContainText("/etc/openwrt_release");
  await page.locator('#nodeDialog [data-close="nodeDialog"]').click();

  await page.getByRole("button", { name: "编辑节点 E2E Router" }).click();
  await expect(page.locator("#nodeDialog")).toBeVisible();
  await expect(page.locator("#nodeEditorRouterId")).toHaveValue("192.0.2.1");
  await page.locator('#nodeDialog [data-close="nodeDialog"]').click();

  await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
  await expect(page.locator("#nodeEditorSshHost")).toBeEnabled();
  await expect(page.locator("#nodeEditorSshPort")).toBeEnabled();
  await expect(page.locator("#sshHostField")).toContainText("可修改为公网地址");
  await page.locator('#nodeDialog [data-close="nodeDialog"]').click();

  await page.locator("#resourcePeersTab").click();
  await page.locator("#managementPeerRows .row-edit-button").click();
  await expect(page.locator("#peerDialog")).toBeVisible();
  await expect(page.locator("#peerEditorAddress")).toHaveValue("192.0.2.2");
  await page.locator('#peerDialog [data-close="peerDialog"]').click();
  await page.locator("#resource-peers .primary-button").click();
  await page.locator("#peerEditorName").fill("");
  await page.locator("#savePeerButton").click();
  await expect(page.locator("#peerEditorName")).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#toastRegion")).toContainText("Peer 名称");
  await page.locator('#peerDialog [data-close="peerDialog"]').click();

  await page.locator("#resourceDefinesTab").click();
  await page.locator('#managementDefineRows .row-edit-button[title="编辑 Define"]').click();
  await expect(page.locator("#policyResourceDialog")).toBeVisible();
  await expect(page.locator("#policyResourceSourceLabel")).toContainText("CIDR");
  await expect(page.locator('#policyResourceNodeScope input[value="selected"]')).toBeChecked();
  await expect(page.locator('.policy-scope-node input[value="local"]')).toBeChecked();
  await page.locator('#policyResourceDialog [data-close="policyResourceDialog"]').click();

  await page.locator("#resourceFunctionsTab").click();
  await page.locator("#resource-functions .primary-button").click();
  await expect(page.locator("#policyResourceDialog")).toBeVisible();
  await page.locator("#policyResourceNodeScope .segmented-control label").filter({ hasText: "指定节点" }).click();
  await page.locator("#savePolicyResourceButton").click();
  await expect(page.locator("#policyResourceNodeScope")).toHaveAttribute("aria-invalid", "true");
  await page.locator('.policy-scope-node input[value="local"]').check();
  await expect(page.locator("#policySourceReferences")).toContainText("e2e_peer CIDRs");
  await page.locator('.policy-scope-node input[value="edge"]').check();
  await expect(page.locator("#policySourceReferences")).not.toContainText("e2e_peer CIDRs");
  await expect(page.locator("#policyResourceNodeScope")).toContainText("已选择 2 个节点");
  page.once('dialog', confirmation => confirmation.accept());
  await page.locator('#policyResourceDialog [data-close="policyResourceDialog"]').click();

  await page.locator("#resourceFiltersTab").click();
  await page.locator("#resource-filters .primary-button").click();
  await expect(page.locator("#policyResourceDialog")).toBeVisible();
  await page.locator("#policyResourceNodeScope .segmented-control label").filter({ hasText: "指定节点" }).click();
  await page.locator('.policy-scope-node input[value="local"]').check();
  await page.locator('.policy-scope-node input[value="edge"]').check();
  await expect(page.locator("#policyResourceNodeScope")).toContainText("已选择 2 个节点");
  page.once('dialog', confirmation => confirmation.accept());
  await page.locator('#policyResourceDialog [data-close="policyResourceDialog"]').click();

  await page.locator("#resourceStaticsTab").click();
  await page.locator("#resource-statics .primary-button").click();
  await expect(page.locator("#staticDialog")).toBeVisible();
  await page.locator("#staticLabel").fill("E2E Static");
  await page.locator("#staticDefineId").selectOption({ index: 1 });
  const defineRoute = page.getByTestId('static-define-route');
  await expect(defineRoute).toHaveCount(1);
  await defineRoute.locator('.static-route-attributes > summary').click();
  await defineRoute.getByRole('button', { name: '设置属性', exact: true }).click();
  const operationRow = page.locator(".static-filter-operation-row").first();
  await expect(operationRow).toBeVisible();
  const overlaps = await operationRow.evaluate((row) => {
    const fields = [...row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")];
    const buttons = [...row.querySelectorAll<HTMLButtonElement>(".static-filter-operation-actions button")];
    return fields.some((field) => buttons.some((button) => {
      const a = field.getBoundingClientRect();
      const b = button.getBoundingClientRect();
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    }));
  });
  expect(overlaps).toBe(false);
  page.once("dialog", dialog => dialog.accept());
  await page.locator('#staticDialog [data-close="staticDialog"]').click();

  await page.locator("#resourceRpkiTab").click();
  await page.locator("#resource-rpki .primary-button").click();
  await expect(page.locator("#rpkiDialog")).toBeVisible();
  await page.locator("#rpkiNodeScope .segmented-control label").filter({ hasText: "指定节点" }).click();
  await page.locator('#rpkiNodeScope .policy-scope-node input[value="local"]').check();
  await page.locator('#rpkiNodeScope .policy-scope-node input[value="edge"]').check();
  await expect(page.locator("#rpkiNodeScope")).toContainText("已选择 2 个节点");
  await page.locator("#rpkiSourceType").selectOption("server");
  await expect(page.locator("#rpkiServerFields")).toBeVisible();
  await page.locator("#rpkiTransport").selectOption("ssh");
  await expect(page.locator("#rpkiSshFields")).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await page.locator('#rpkiDialog [data-close="rpkiDialog"]').click();

  await page.locator("#resourceSourcePoliciesTab").click();
  await page.locator("#resource-sourcePolicies .primary-button").click();
  await expect(page.locator("#sourcePolicyDialog")).toBeVisible();
  await page.locator("#sourcePolicyLabel").fill("E2E 源地址出口");
  await page.locator(".source-policy-import summary").click();
  await page.locator(".source-policy-import textarea").fill(JSON.stringify({
    "172.20.177.36": ["162.141.136.139/32", "162.141.136.138/32"],
    "172.20.177.38": ["82.47.33.189/32"],
  }, null, 2));
  await page.getByRole("button", { name: "解析并替换出口组" }).click();
  await expect(page.locator(".source-policy-group")).toHaveCount(2);
  await expect(page.locator(".source-policy-source-row")).toHaveCount(3);
  await expect(page.locator(".source-policy-group").first()).toContainText("2 条");
  await page.locator("#sourcePolicyKernelTable0").fill("50000");
  await expect(page.locator("#sourcePolicyKernelTable0")).toHaveValue("50000");
  await expect(page.locator("#sourcePolicyDialog")).toContainText("kernel table 50000");
  await expect(page.locator("#sourcePolicyDialog")).toContainText("本机手工执行系统规则");
  await expect(page.locator("#sourcePolicyDialog")).toContainText("BIRD 配置片段");
  const sourcePolicyOverflow = await page.locator("#sourcePolicyDialog").evaluate((element) => element.scrollWidth > element.clientWidth + 1);
  expect(sourcePolicyOverflow).toBe(false);
  page.once('dialog', d => d.accept());
  await page.locator("#sourcePolicyDialog").getByRole("button", { name: "关闭" }).click();

  expect(pageErrors).toEqual([]);
});

test("new Agent saves only the last verified configuration and requires a new test after credential renewal", async ({ page }) => {
  const state = await inventoryFixture(page);
  let generation = 0;
  let checks = 0;
  const saves: Array<{ id: string; onboardingPreviewId: string; name: string }> = [];
  await page.route("**/api/nodes/setup-script", route => route.fulfill({ json: {
    script: "#!/bin/sh\n# installer " + ++generation, nodeId: "joined", includeLine: 'include "/etc/birdbox/generated.conf";',
    setupScriptUrl: "https://controller.example/api/nodes/setup-script/short_token",
  } }));
  await page.route("**/api/nodes/test", route => {
    expect(route.request().postDataJSON().id).toBe("joined");
    return route.fulfill({ json: {
      ok: true, runtime: { bird2: true, version: "BIRD version 2.17.5" }, onboardingPreviewId: "checked_" + ++checks,
    } });
  });
  await page.route("**/api/nodes", route => {
    saves.push(route.request().postDataJSON());
    if (saves.length === 1) return route.fulfill({
      status: 409, json: { code: "ONBOARDING_PREVIEW_STALE", error: "Agent 注册已变化，请重新测试连接" },
    });
    return state.saveNode(route);
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resource-nodes .primary-button").click();
  await page.locator("#nodeEditorName").fill("New Agent");
  await page.locator("#nodeEditorRouterId").fill("192.0.2.51");
  const generate = page.locator("#generateNodeSetupButton");
  const check = page.locator("#testNodeConnectionButton");
  const save = page.locator("#saveNodeButton");
  await generate.click();
  await expect(page.locator("#nodeSetupCommand")).toContainText('fi && sh -n "$file" && sh "$file"');
  await expect(page.getByLabel("Agent 接入进度")).toContainText("尚未纳管");
  await check.click();
  await expect(page.getByLabel("Agent 接入进度")).toContainText("待保存纳管");
  await expect(page.locator("#nodeOnboardingPanel")).toContainText("BIRD version 2.17.5");
  await expect(save).toBeEnabled();
  await generate.click();
  await expect(page.locator("#nodeSetupScript")).toContainText("installer 2");
  await expect(save).toBeDisabled();
  await check.click();
  await save.click();
  await expect(page.locator("#nodeOnboardingPanel")).toContainText("请重新测试连接");
  await expect(page.locator("#nodeEditorName")).toHaveValue("New Agent");
  await expect(save).toBeDisabled();
  await check.click();
  await save.click();
  await expect(page.locator("#nodeDialog")).not.toBeVisible();
  await expect(page.locator("#nodeSetupScript")).toHaveCount(0);
  expect(saves.map(row => [row.id, row.onboardingPreviewId, row.name])).toEqual([
    ["joined", "checked_2", "New Agent"], ["joined", "checked_3", "New Agent"],
  ]);
});

async function openAgentEditor(page: import("@playwright/test").Page): Promise<void> {
  await page.route("**/api/dashboard**", async route => {
    const response = await route.fetch();
    const dashboard = await response.json();
    const node = dashboard.inventory.nodes.find((item: { id: string }) => item.id === "edge");
    Object.assign(node, { transport: "agent", sshUser: null, sshHost: null, sshPort: null, deploymentMode: "include" });
    await route.fulfill({ response, json: dashboard });
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
}

test("a closed node editor cannot restart a single Agent upgrade poll from an old status response", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  let statusRequests = 0;
  let upgrades = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/agent/status", async route => {
    statusRequests++;
    if (statusRequests === 2) await held;
    await route.fulfill({ json: { targetVersion: "current", agents: [{
      nodeId: "edge", connected: true, architecture: "mips64el", platform: "linux", agentVersion: statusRequests > 2 ? "current" : "old",
    }] } });
  });
  await page.route("**/api/agent/nodes/edge/upgrade", route => {
    upgrades++;
    expect(route.request().postDataJSON()).toEqual({});
    return route.fulfill({ status: 202, json: { nodeId: "edge", taskId: "upgrade_1", stage: "replaced",
      targetVersion: "current", ok: true, stdout: "", stderr: "", result: { version: "current" } } });
  });
  await openAgentEditor(page);
  const upgradePanel = page.locator("#nodeAgentSelfUpgradePanel");
  await expect(upgradePanel).toContainText("在线 · old");
  await upgradePanel.getByRole("button", { name: "升级到当前版本" }).click();
  await expect(upgradePanel).toContainText("等待 Agent 重新注册");
  try {
    await expect.poll(() => statusRequests).toBe(2);
    await page.locator('#nodeDialog [data-close="nodeDialog"]').click();
  } finally {
    release();
  }
  await expect(page.locator("#nodeDialog")).not.toBeVisible();
  await page.waitForTimeout(2300);
  expect(statusRequests).toBe(2);
  await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
  await expect(upgradePanel).toContainText("在线 · current");
  await expect(upgradePanel.getByRole("button", { name: "已是当前版本" })).toBeDisabled();
  await expect(upgradePanel).not.toContainText("正在等待");
  expect(upgrades).toBe(1);
  expect(errors).toEqual([]);
});

test("a committed Agent removal with cleanup pending shows the correct node and no empty SSH target", async ({ page }) => {
  const confirmations: string[] = [];
  const deletes: string[] = [];
  page.on("dialog", dialog => {
    confirmations.push(dialog.message());
    return dialog.accept(dialog.type() === "prompt" ? "强制删除 edge" : undefined);
  });
  await page.route("**/api/agent/status", route => route.fulfill({ json: { agents: [] } }));
  await page.route("**/api/nodes/edge?force=true", route => {
    deletes.push(route.request().method());
    return route.fulfill({ status: 503, json: {
      code: "DEPLOYMENT_CLEANUP_PENDING", error: "库存已提交，正在恢复凭据清理", deployment: { applied: true },
    } });
  });
  await openAgentEditor(page);
  await page.getByText("节点无法连接时删除", { exact: true }).click();
  await page.locator("#forceDeleteNodeButton").click();
  const cleanup = page.locator("#nodeCleanupDialog");
  await expect(cleanup).toBeVisible();
  await expect(cleanup).toContainText("Agent edge");
  await expect(cleanup).toContainText("停用该节点的 birdbox-agent 服务");
  await expect(cleanup).not.toContainText("authorized_keys");
  await expect(page.locator("#nodeDialog")).not.toBeVisible();
  expect(confirmations).toHaveLength(2);
  expect(confirmations[0]).toContain("Agent edge");
  expect(confirmations[0]).not.toContain("null:null");
  expect(deletes).toEqual(["DELETE"]);
});

test("节点资料编辑保留打开时的版本，对比后仅在测试连接通过时请求重新同步", async ({ page }) => {
  const state = await inventoryFixture(page, 7, inventory => {
    // The seed SSH node uses legacy mode, which requires migration before a connection test.
    const node = inventory.nodes.find(item => item.id === "edge")!;
    Object.assign(node, { sshIdentity: "managed", deploymentMode: "include" });
  });
  const writes: Array<{ inventoryRevision: number; name: string; resync: boolean }> = [];
  await page.route("**/api/nodes/test", route => route.fulfill({ json: { ok: true, runtime: { version: "BIRD 2.17", bird2: true } } }));
  await page.route("**/api/nodes/edge", route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    if (writes.length === 1) {
      state.revision = 8;
      state.inventory.nodes.find(item => item.id === "edge")!.name = "Remote change";
      return route.fulfill({ status: 409, json: { code: "STATE_CONFLICT", error: "节点库存已变化" } });
    }
    return state.saveNode(route);
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.getByRole("button", { name: "编辑节点 E2E Edge" }).click();
  const dialog = page.locator("#nodeDialog");
  await dialog.locator("#nodeEditorName").fill("Local change");
  await dialog.locator("#saveNodeButton").click();
  await expect(dialog.locator("#saveNodeButton")).toBeDisabled();
  await dialog.getByRole("button", { name: "加载最新版本并对比" }).click();
  await expect(dialog.getByLabel("库存冲突对比")).toContainText("Remote change");
  await expect(dialog.locator("#forceDeleteNodeButton")).toBeDisabled();
  await dialog.getByRole("button", { name: "保留草稿，继续编辑" }).click();
  await expect(dialog.locator("#nodeEditorName")).toHaveValue("Local change");
  await dialog.locator("#testNodeConnectionButton").click();
  await expect(dialog).toContainText("保存时将重新同步配置");
  await dialog.locator("#saveNodeButton").click();
  await expect(dialog).not.toBeVisible();
  expect(writes.map(({ inventoryRevision, name, resync }) => [inventoryRevision, name, resync])).toEqual([
    [7, "Local change", false], [8, "Local change", true],
  ]);
});

test("已有会话的 Peer 要核对节点、协议和两组参数后才下发，仅改名直接保存", async ({ page }) => {
  const state = await inventoryFixture(page, 31);
  const writes: Array<Record<string, unknown>> = [];
  await page.route("**/api/peers/*", route => {
    expect(route.request().method()).toBe("PUT");
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    const body = route.request().postDataJSON();
    writes.push(body);
    const peer = state.inventory.peers.find(item => item.id === id)!;
    const { name, address, asn, port } = body;
    Object.assign(peer, { name, address, asn, port });
    return route.fulfill({ json: { peer, ...state.commit([peer.nodeId]) } });
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourcePeersTab").click();
  const peer = state.inventory.peers.find(item => item.address === "192.0.2.2")!;
  const session = state.inventory.sessions.find(item => item.peerId === peer.id)!;
  const edit = page.getByRole("button", { name: "编辑 Peer " + peer.name });
  await edit.click();
  const editor = page.locator("#peerDialog");
  const confirm = page.locator("#peerApplyDialog");
  await expect(editor.locator("#deletePeerButton")).toBeDisabled();
  await expect(editor.locator("#peerDeleteBlock")).toContainText(session.protocolName);
  const save = editor.locator("#savePeerButton");
  await editor.locator("#peerEditorAddress").fill("192.0.2.201");
  await editor.locator("#peerEditorAsn").fill("64589");
  await editor.locator("#peerEditorPort").fill("1179");
  await save.click();
  await expect(confirm).toBeVisible();
  for (const value of ["E2E Router", session.protocolName, "192.0.2.2", "AS64513", "端口 179", "192.0.2.201", "AS64589", "端口 1179"]) {
    await expect(confirm).toContainText(value);
  }
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(editor.locator("#peerEditorAddress")).toHaveValue("192.0.2.201");
  await save.click();
  await expect(confirm).toBeVisible();
  expect(writes).toHaveLength(0);
  await confirm.getByRole("button", { name: "保存并应用" }).click();
  await expect(editor).toBeHidden();
  await expect(page.locator("#toastRegion")).toContainText("Peer 已更新");
  expect(writes).toEqual([{ name: peer.name, address: "192.0.2.201", asn: 64589, port: 1179, inventoryRevision: 31 }]);
  await edit.click();
  await editor.locator("#peerEditorName").fill("Renamed Peer");
  await save.click();
  await expect(editor).toBeHidden();
  await expect(confirm).toBeHidden();
  expect(writes[1]).toMatchObject({ name: "Renamed Peer", inventoryRevision: 32 });
});

test("Peer 冲突时能采用最新配置，删除已完成后列表刷新失败不重复删除", async ({ page }) => {
  const state = await inventoryFixture(page, 11);
  const writes: Array<[string, number]> = [];
  await page.route("**/api/peers/*", async route => {
    const method = route.request().method();
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    writes.push([method, route.request().postDataJSON().inventoryRevision]);
    if (method === "PUT") {
      state.revision = 12;
      state.inventory.peers.find(item => item.id === id)!.name = "Latest Peer";
      state.inventory.sessions = state.inventory.sessions.filter(session => session.peerId !== id);
      return route.fulfill({ status: 409, json: { code: "STATE_CONFLICT", error: "Peer 库存已变化" } });
    }
    state.unavailable = true;
    state.inventory.peers = state.inventory.peers.filter(peer => peer.id !== id);
    return route.fulfill({ json: state.commit() });
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourcePeersTab").click();
  await page.locator("#managementPeerRows .row-edit-button").first().click();
  const dialog = page.locator("#peerDialog");
  await dialog.locator("#peerEditorName").fill("Local draft");
  await dialog.locator("#savePeerButton").click();
  await dialog.getByRole("button", { name: "加载最新版本并对比" }).click();
  await expect(dialog.locator("#peerEditorName")).toHaveValue("Local draft");
  await dialog.getByRole("button", { name: "采用最新版本" }).click();
  await expect(dialog.locator("#peerEditorName")).toHaveValue("Latest Peer");
  page.once("dialog", d => d.accept());
  await dialog.locator("#deletePeerButton").click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator("#toastRegion")).toContainText("Peer 已删除。列表刷新失败");
  expect(writes).toEqual([["PUT", 11], ["DELETE", 12]]);
});

test("新 Agent 的接入凭据过期后保留表单并要求重新测试", async ({ page }) => {
  const state = await inventoryFixture(page);
  let checks = 0;
  const saves: string[] = [];
  await page.route("**/api/nodes/setup-script", route => route.fulfill({ json: {
    script: "# isolated installer", nodeId: "expiring", includeLine: 'include "/etc/birdbox/generated.conf";',
  } }));
  await page.route("**/api/nodes/test", route => route.fulfill({ json: {
    ok: true, runtime: { bird2: true, version: "BIRD version 2" }, onboardingPreviewId: "ticket_" + ++checks,
  } }));
  await page.route("**/api/nodes", route => {
    saves.push(route.request().postDataJSON().onboardingPreviewId);
    return state.saveNode(route);
  });
  await page.clock.install();
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resource-nodes .primary-button").click();
  await page.locator("#nodeEditorName").fill("Temporary Check");
  await page.locator("#nodeEditorRouterId").fill("192.0.2.52");
  await page.locator("#generateNodeSetupButton").click();
  const check = page.locator("#testNodeConnectionButton");
  const save = page.locator("#saveNodeButton");
  await check.click();
  await expect(save).toBeEnabled();
  await page.clock.fastForward(301_000);
  await expect(save).toBeDisabled();
  await expect(page.locator("#nodeOnboardingPanel")).toContainText("连接测试已过期");
  await expect(page.locator("#nodeEditorName")).toHaveValue("Temporary Check");
  expect(saves).toEqual([]);
  await check.click();
  await save.click();
  await expect(page.locator("#nodeDialog")).toBeHidden();
  expect(saves).toEqual(["ticket_2"]);
});

test("资源懒加载后十一种编辑器都能打开，关闭不提交，暗色窄屏可操作", async ({ page }, testInfo) => {
  const errors: string[] = [];
  const writes: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await authenticate(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && /^\/api\/(nodes|peers|defines|functions|filters|rpki|source-policies|statics|directs|kernels|pipes)$/.test(path)) {
      writes.push(path);
    }
  });
  const tab = page.locator("#resourceWorkspaceTab");
  await tab.click();
  await expect(page.locator("#resource-nodes")).toBeVisible();
  await page.locator("#sessionWorkspaceTab").click();
  await tab.click();
  await expect(page.locator("#resourceTypes [role=tab]")).toHaveCount(11);
  if (testInfo.project.name === "mobile") await page.setViewportSize({ width: 320, height: 660 });
  else await page.setViewportSize({ width: 1200, height: 740 });
  const kinds = {
    nodes: "nodeDialog", peers: "peerDialog", defines: "policyResourceDialog", statics: "staticDialog",
    directs: "systemProtocolDialog", pipes: "pipeDialog", kernels: "systemProtocolDialog",
    functions: "policyResourceDialog", filters: "policyResourceDialog", rpki: "rpkiDialog", sourcePolicies: "sourcePolicyDialog",
  };
  for (const [kind, id] of Object.entries(kinds)) {
    await test.step(kind, async () => {
      await page.locator(`[data-resource-tab="${kind}"]`).click();
      const panel = page.locator("#resource-" + kind);
      await expect(panel).toBeVisible();
      await panel.locator(".resource-heading-actions .primary-button").click();
      const dialog = page.locator("#" + id);
      await expect(dialog).toBeVisible();
      await expect(page.locator("dialog[open]")).toHaveCount(1);
      await expect(dialog.locator(".form-footer")).toBeVisible();
      const sizes = await dialog.evaluate(element => {
        const body = element.querySelector<HTMLElement>(".form-body")!;
        const footer = element.querySelector<HTMLElement>(".form-footer")!;
        const box = element.getBoundingClientRect();
        return {
          bodyOverflow: body.scrollWidth - body.clientWidth,
          footerOverflow: footer.scrollWidth - footer.clientWidth,
          dialogOverflow: Math.max(-box.left, box.right - innerWidth, box.bottom - innerHeight),
        };
      });
      expect.soft(sizes.bodyOverflow, kind + " editor body").toBeLessThanOrEqual(1);
      expect.soft(sizes.footerOverflow, kind + " footer").toBeLessThanOrEqual(1);
      expect.soft(sizes.dialogOverflow, kind + " bounds").toBeLessThanOrEqual(1);
      if (kind === "sourcePolicies" || kind === "nodes") await page.screenshot({ path: testInfo.outputPath(kind + "-dark.png") });
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    });
  }
  expect(writes).toHaveLength(0);
  expect(errors).toHaveLength(0);
});

test("Peer 删除受阻时能核对会话，取消离开会保留 Peer 修改且不会写入", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", request => {
    if (["DELETE", "PUT"].includes(request.method()) && /\/api\/(?:peers|sessions)\//.test(request.url())) {
      writes.push(request.url());
    }
  });
  await authenticate(page);
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resourcePeersTab").click();
  await page.getByRole("button", { name: /编辑 Peer Documentation Peer/ }).click();
  const editor = page.locator("#peerDialog");
  const open = editor.getByRole("button", { name: /查看会话 e2e_peer/ });
  await expect(editor.locator("#deletePeerButton")).toBeDisabled();
  await editor.locator("#peerEditorName").fill("Peer 草稿");
  page.once("dialog", dialog => dialog.dismiss());
  await open.click();
  await expect(editor.locator("#peerEditorName")).toHaveValue("Peer 草稿");
  page.once("dialog", dialog => dialog.accept());
  await open.click();
  await expect(editor).not.toBeVisible();
  await expect(page.locator("#sessionWorkspace")).toBeVisible();
  await expect(page.locator("#protocolName")).toHaveValue("e2e_peer");
  expect(writes).toEqual([]);
});
