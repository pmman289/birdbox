import { setupResourceApi } from "./helpers/resource-api.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import Fastify from "fastify";
import { mutationRoutes } from "../src/http/mutation-routes.js";

import {
  NodeOnboardingService,
  globalRpkiFileRequirements,
  onboardingValidationError,
} from "../src/node-onboarding-service.js";
import { validateInventory } from "../src/bird.js";
import { expandIbgpDomain, normalizeIbgpDomain } from "../src/ibgp-domain.js";
import { normalizeOspfDomain, toOspfDomainModel } from "../src/ospf.js";
import { AgentBroker } from "../src/agent-broker.js";
import { ensureAgentControllerUrl } from "../src/agent-setup-script.js";
import { setupCommand } from "../packages/contracts/src/setup-command.js";
import { DeploymentService } from "../src/deployment-service.js";
import { nodeProcess } from "../src/node-process.js";
import { MemoryDatabase } from "../src/database.js";
import { InventoryStore } from "../src/store.js";

const globalFileRpki = {
  id: "rpki_global_files",
  nodeIds: null,
  label: "DN42 ROA",
  name: "dn42_roa",
  enabled: true,
  sourceType: "file",
  roa4Table: "ROA_DN42_V4",
  roa6Table: "ROA_DN42_V6",
  file4: "/etc/bird/roa_dn42.conf",
  file6: "/etc/bird/roa_dn42_v6.conf",
};

function inventoryWithRpki(rpki) {
  return {
    version: 25,
    nodes: [],
    peers: [],
    defines: [],
    functions: [],
    filters: [],
    rpki,
    staticProtocols: [],
    sessions: [],
    ibgpDomains: [],
  };
}

function shellSyntax(script) {
  const child = spawn("sh", ["-n"], { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(script);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stderr }));
  });
}

test("adds actionable global RPKI file requirements to node onboarding", async () => {
  const inventory = inventoryWithRpki([
    globalFileRpki,
    { ...globalFileRpki, id: "rpki_disabled", label: "Disabled ROA", enabled: false },
    { ...globalFileRpki, id: "rpki_scoped", label: "Scoped ROA", nodeIds: ["existing"] },
    {
      id: "rpki_global_server",
      nodeIds: null,
      label: "RPKI RTR",
      name: "rpki_rtr",
      enabled: true,
      sourceType: "server",
      roa4Table: "ROA_RTR_V4",
      roa6Table: null,
      remote: "rpki.example",
      port: 323,
      transport: "tcp",
    },
  ]);
  const requirements = globalRpkiFileRequirements(inventory);
  assert.deepEqual(requirements, [
    {
      resourceId: "rpki_global_files",
      resourceLabel: "DN42 ROA",
      family: "ipv4",
      path: "/etc/bird/roa_dn42.conf",
    },
    {
      resourceId: "rpki_global_files",
      resourceLabel: "DN42 ROA",
      family: "ipv6",
      path: "/etc/bird/roa_dn42_v6.conf",
    },
  ]);

  const service = new NodeOnboardingService({
    store: { read: async () => inventory },
    deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(),
    controllerPublicKey: () => "ssh-ed25519 test-controller-key birdbox",
    makeId: () => "unused",
    addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }),
    getEvents: () => [],
  });
  const response = await service.createSetupScript({
    name: "New router",
    transport: "ssh",
    sshHost: "192.0.2.10",
    sshUser: "birdbox",
    routerId: "192.0.2.10",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.payload.rpkiRequirements, requirements);
  assert.match(response.payload.script, /全节点 RPKI 资源“DN42 ROA”缺少 IPV4 ROA 文件：\/etc\/bird\/roa_dn42\.conf/);
  assert.match(response.payload.script, /若资源不适用于此节点，请在 Birdbox 中把 RPKI 作用域改为指定节点/);
  assert.doesNotMatch(response.payload.script, /RPKI RTR/);
  assert.ok(response.payload.script.indexOf("RPKI_MISSING=0") < response.payload.script.indexOf("test -f \"$MAIN_CONFIG\""));
  const syntax = await shellSyntax(response.payload.script);
  assert.equal(syntax.code, 0, syntax.stderr);
});

test("Agent setup distinguishes an unreachable production loopback URL from an invalid URL", () => {
  const production = { NODE_ENV: "production" };
  for (const host of ["127.0.0.1", "localhost", "localhost.", "[::1]", "[::ffff:127.0.0.1]"]) {
    const url = "http://" + host + ":3000";
    assert.throws(() => ensureAgentControllerUrl(url, production), { code: "PUBLIC_URL_LOOPBACK", status: 409 });
    ensureAgentControllerUrl(url, { ...production, BIRDBOX_ALLOW_LOOPBACK_PUBLIC_URL: "true" });
  }
  for (const url of ["http://0.0.0.0", "https://[::]", "https://user@host", "https://host?a", "https://host\n/path"]) {
    assert.throws(() => ensureAgentControllerUrl(url, production), { code: "PUBLIC_URL_INVALID", status: 500 });
  }
  ensureAgentControllerUrl("https://controller.example/box", production);
});

test("one-line setup quotes the full URL and requires a complete, syntactically valid download", async () => {
  const command = setupCommand("https://controller.example/branch's/$release/api/nodes/setup-script/test");
  assert.ok(command.includes(`url='https://controller.example/branch'"'"'s/$release/api/nodes/setup-script/test'`));
  assert.ok(command.includes('fi && sh -n "$file" && sh "$file"'));
  assert.ok(command.includes(`trap 'rm -f "$file"' 0`));
  assert.doesNotMatch(command, /\|\s*sh\b|\n/);
  const syntax = await shellSyntax(command);
  assert.equal(syntax.code, 0, syntax.stderr);
});

test("defaults new onboarding to an Agent installer with valid shell syntax", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const service = new NodeOnboardingService({
    store: { read: async () => inventoryWithRpki([]) }, deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(), controllerPublicKey: () => "",
    makeId: () => "agent_test", addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }), getEvents: () => [],
    agentBroker: broker, agentControllerUrl: "https://controller.example",
  });
  const response = await service.createSetupScript({ name: "Agent router", routerId: "192.0.2.10" });
  assert.equal(response.status, 200);
  assert.equal(response.payload.nodeId, "agent_test");
  assert.match(response.payload.script, /birdbox-agent/);
  assert.match(response.payload.script, /BIRDBOX_AGENT_REQUIRE_HTTPS=true/);
  assert.match(response.payload.setupScriptUrl, /^https:\/\/controller\.example\/api\/nodes\/setup-script\/[A-Za-z0-9_-]{32,}$/);
  assert.match(response.payload.script, /systemd|openwrt|init\.d/);
  assert.ok(response.payload.script.indexOf("CHECKSUM_URL") < response.payload.script.indexOf("mv -f \"$TMP\""));
  assert.ok(response.payload.script.includes("EXPECTED=$(sed 's/[[:space:]]//g' < \"$CHECKSUM_TMP\")"));
  assert.doesNotMatch(response.payload.script, /tr -d '\[:space:\]'/);
  assert.match(response.payload.script, /if \/etc\/init\.d\/birdbox-agent running/);
  assert.match(response.payload.script, /then \/etc\/init\.d\/birdbox-agent restart; else \/etc\/init\.d\/birdbox-agent start; fi/);
  assert.match(response.payload.script, /Birdbox Agent 已启动，等待主控注册/);
  assert.match(response.payload.script, /Birdbox Agent 启动失败，请执行 \/etc\/init\.d\/birdbox-agent status 和 logread 查看原因/);
  const syntax = await shellSyntax(response.payload.script);
  assert.equal(syntax.code, 0, syntax.stderr);
  const deliveryToken = response.payload.setupScriptUrl.split("/").pop();
  assert.equal(await service.getSetupScript(deliveryToken), response.payload.script);
  assert.equal(await service.getSetupScript(deliveryToken), response.payload.script);
  assert.equal(await service.getSetupScript(deliveryToken), response.payload.script);
  await assert.rejects(() => service.getSetupScript(deliveryToken), /准备脚本不存在或已过期/);
});

async function registerNewAgent(h) {
  const node = { name: "Added", transport: "agent", routerId: "192.0.2.11", id: "agent_created" };
  const { payload: setup } = await h.service.createSetupScript(node);
  const registration = { nodeId: node.id, token: setup.agentToken, agentVersion: "agent-only", protocolVersion: 1 };
  await h.broker.register(registration);
  h.outputs.set(node.id + ":bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
  return { node, registration };
}

test("Agent onboarding inspects the actual BIRD version and validates without requiring inbound SSH", async t => {
  const h = await agentOnboarding(t);
  const { node } = await registerNewAgent(h);
  const tested = await h.service.test(node);
  assert.equal(tested.payload.ok, true);
  assert.equal(tested.payload.runtime.version, "BIRD version 2.17.5");
  assert.ok(tested.payload.onboardingPreviewId);
  assert.deepEqual(h.calls.map(call => call.method), ["bird.access", "bird.inspect", "bird.stage"]);
  const created = await h.service.create(node);
  assert.equal(created.payload.node.transport, "agent");
  assert.equal(created.payload.deployment.applied, false);
  assert.equal(h.calls.length, 3, "legacy creation without an explicit preview remains inventory-only");
});

test("an online Agent alone cannot certify a broken BIRD control socket, version or generated include", async t => {
  const h = await agentOnboarding(t);
  const { node } = await registerNewAgent(h);
  h.failures.set(node.id + ":bird.access", "BIRD socket missing");
  await assert.rejects(h.service.test(node), /socket missing/);
  h.failures.clear();
  h.outputs.set(node.id + ":bird.inspect", "BIRD version 1.6.8\n---BIRDBOX---\n");
  await assert.rejects(h.service.test(node), /BIRD 2/);
  assert.equal(h.calls.some(call => call.method === "bird.stage"), false);
  h.outputs.set(node.id + ":bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
  h.outputs.set(node.id + ":bird.access", "BIRD 3.1 ready.\n");
  await assert.rejects(h.service.test(node), /BIRD 2/);
  h.outputs.set(node.id + ":bird.access", "BIRD 2.17.5 ready.\n");
  h.outputs.set(node.id + ":bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n0001 BIRD 3.1 ready.\n");
  await assert.rejects(h.service.test(node), /BIRD 2/);
  assert.equal(h.calls.some(call => call.method === "bird.stage"), false);
  h.outputs.set(node.id + ":bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n0001 BIRD 2.17.5 ready.\n");
  h.failures.set(node.id + ":bird.stage", "missing active include");
  await assert.rejects(h.service.test(node), /missing active include/);
  assert.equal((await h.store.read()).nodes.length, 2);
});

test("a tested Agent without inherited resources joins without replacing a preinstalled config", async t => {
  const h = await agentOnboarding(t);
  const { node, registration } = await registerNewAgent(h);
  const { onboardingPreviewId } = (await h.service.test(node)).payload;
  h.calls.length = 0;
  const { payload } = await h.service.create({ ...node, onboardingPreviewId });
  assert.deepEqual(payload.deployment.nodeIds, []);
  assert.deepEqual(h.calls, []);
  assert.equal(h.broker.authenticate(node.id, registration.token), true);
  assert.equal((await h.store.read()).nodes.length, 3);
  await assert.rejects(h.service.create({ ...node, onboardingPreviewId }), { code: "ONBOARDING_PREVIEW_STALE" });
});

test("Agent onboarding reviews bind form fields, registration and the inventory snapshot", async t => {
  const h = await agentOnboarding(t);
  const { node, registration } = await registerNewAgent(h);
  const { onboardingPreviewId } = (await h.service.test(node)).payload;
  const request = { ...node, onboardingPreviewId };
  const stale = { status: 409, code: "ONBOARDING_PREVIEW_STALE" };
  await assert.rejects(h.service.create({ ...request, routerId: "192.0.2.12" }), stale);
  await h.broker.register(registration);
  await assert.rejects(h.service.create(request), stale);
  const second = (await h.service.test(node)).payload;
  await h.store.mutate(draft => { draft.nodes[0].name = "Renamed"; });
  await assert.rejects(h.service.create({ ...node, onboardingPreviewId: second.onboardingPreviewId }), stale);
  assert.equal((await h.store.read()).nodes.length, 2);
  assert.equal(h.calls.some(call => call.method === "bird.apply"), false);
});

for (const failRules of [false, true]) {
  test(`a new Agent inherits global BIRD and system rules atomically (rule failure: ${failRules})`, async t => {
    const h = await agentOnboarding(t);
    const preview = await h.request("POST", "/api/source-policies/preview", {
      label: "Global mapping", nodeIds: null, groups: [{ egressAddress: "192.0.2.100", sources: ["198.18.10.0/24"] }],
      copyInternalRoutes: false, internalDefineIds: [], enabled: true,
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const { resource } = preview.json();
    await h.store.mutate(draft => { draft.sourcePolicies.push(resource); });
    const { node, registration } = await registerNewAgent(h);
    const { onboardingPreviewId } = (await h.service.test(node)).payload;
    h.calls.length = 0;
    if (failRules) h.failures.set(node.id + ":network.ip_rules", params => params.rules.length ? "rules rejected" : null);
    const operation = h.service.create({ ...node, onboardingPreviewId });
    if (failRules) {
      await assert.rejects(operation, /rules rejected/);
      assert.equal((await h.store.read()).nodes.length, 2);
      assert.deepEqual(h.calls.map(call => call.method), ["bird.stage", "bird.apply", "network.ip_rules", "bird.rollback", "network.ip_rules"]);
      assert.deepEqual(h.calls[4].params.rules, []);
      assert.deepEqual(h.calls[4].params.removeRules, h.calls[2].params.rules);
      assert.equal(h.calls[3].params.deploymentId, h.calls[1].params.deploymentId);
    } else {
      const { payload } = await operation;
      assert.deepEqual(payload.deployment.nodeIds, [node.id]);
      assert.deepEqual(h.calls.map(call => call.method), ["bird.stage", "bird.apply", "network.ip_rules"]);
      assert.equal((await h.store.read()).nodes.length, 3);
    }
    assert.ok(h.calls.every(call => call.nodeId === node.id));
    assert.ok(h.calls[2].params.rules.length);
    assert.equal(h.broker.authenticate(node.id, registration.token), true);
    assert.equal((await h.deploymentService.readJournal()).active, null);
  });
}

test("keeps the existing node ID in an Agent upgrade script", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const legacyNode = {
    id: "legacy_upgrade_node",
    name: "Legacy router",
    kind: "managed-node",
    transport: "ssh",
    sshHost: "192.0.2.20",
    sshPort: 22,
    sshUser: "birdbox",
    sshIdentity: "managed",
    deploymentMode: "include",
    mainConfigPath: "/etc/bird/bird.conf",
    generatedConfigPath: "/var/lib/birdbox/generated.conf",
    socketPath: "/run/bird/bird.ctl",
    routerId: "192.0.2.20",
    igpAddress: "192.0.2.20",
    listenPort: 179,
  };
  const service = new NodeOnboardingService({
    store: { read: async () => ({ ...inventoryWithRpki([]), nodes: [legacyNode] }) },
    deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(),
    controllerPublicKey: () => "",
    makeId: () => "unused",
    addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }),
    getEvents: () => [],
    agentBroker: broker,
    agentControllerUrl: "https://controller.example",
  });
  const response = await service.createAgentUpgradeScript(legacyNode.id);
  assert.equal(response.payload.nodeId, legacyNode.id);
  assert.match(response.payload.script, /BIRDBOX_NODE_ID='legacy_upgrade_node'/);
  assert.doesNotMatch(response.payload.script, /BIRDBOX_NODE_ID='node_onboarding'/);
});

for (const transport of ["agent", "ssh"]) {
  test(`retrieves an existing ${transport} installer without changing inventory or disconnecting the node`, async () => {
    const broker = new AgentBroker({ database: new MemoryDatabase() });
    await broker.initialize();
    const nodeId = "existing_router";
    const node = {
      id: nodeId, name: "Reinstalled router", transport,
      routerId: "192.0.2.20", sshHost: "192.0.2.20", sshUser: "birdbox",
      sshIdentity: "managed", deploymentMode: "include",
      mainConfigPath: "/etc/bird.conf", generatedConfigPath: "/etc/birdbox/generated.conf", socketPath: "/var/run/bird.ctl",
    };
    const inventory = validateInventory({
      ...inventoryWithRpki([]), nodes: [node],
      ospfDomains: [normalizeOspfDomain({
        id: "preserved_ospf", name: "Preserved OSPF",
        nodeConfigs: [{ nodeId, enabled: true, versions: ["ospfv2", "ospfv3"] }], links: [],
      })],
      defines: [{ id: "preserved_define", name: "PRESERVED_PREFIXES", nodeIds: [nodeId], type: "cidr4", entries: ["198.51.100.0/24"], enabled: true }],
    });
    const snapshot = structuredClone(inventory);
    const oldToken = await broker.issueToken(nodeId);
    let lockEntries = 0;
    const lockOptions = [];
    const service = new NodeOnboardingService({
      store: { read: async () => inventory },
      deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
      withDeploymentLock: async (operation, options) => {
        lockEntries += 1;
        lockOptions.push(options);
        if (!options?.allowPendingJournal) throw new Error("未完成部署恢复，暂不接受新的部署");
        return operation();
      },
      controllerPublicKey: () => "ssh-ed25519 test-controller-key birdbox",
      makeId: () => { throw new Error("must reuse existing identity"); },
      addEvent: () => ({ timestamp: "", level: "warning", message: "", nodeId }), getEvents: () => [],
      agentBroker: broker, agentControllerUrl: "https://controller.example",
    });
    if (transport === "agent") {
      await broker.register({ nodeId, token: oldToken, agentVersion: "test", protocolVersion: 1 });
    }
    const response = await service.createReinstallScript(nodeId);
    if (transport === "agent") {
      assert.equal(broker.authenticate(nodeId, oldToken), true);
      assert.equal(broker.status(nodeId).connected, true);
    }
    assert.equal(response.status, 200);
    assert.match(response.payload.script, /MAIN_CONFIG='\/etc\/bird.conf'/);
    assert.match(response.payload.script, /GENERATED_CONFIG='\/etc\/birdbox\/generated.conf'/);
    assert.doesNotMatch(response.payload.script, /wrong_node|wrong.conf/);
    assert.deepEqual(inventory, snapshot);
    assert.ok(lockEntries > 0);
    assert.equal(lockOptions.at(-1)?.allowPendingJournal, true);
    assert.equal((await shellSyntax(response.payload.script)).code, 0);
    const deliveryToken = response.payload.setupScriptUrl.split("/").pop();
    assert.equal(await service.getSetupScript(deliveryToken), response.payload.script);
    if (transport === "agent") {
      assert.equal(response.payload.nodeId, nodeId);
      assert.notEqual(response.payload.agentToken, oldToken);
      assert.match(response.payload.script, /BIRDBOX_NODE_ID='existing_router'/);
      await broker.register({ nodeId, token: oldToken, agentVersion: "test", protocolVersion: 1 });
      await broker.register({ nodeId, token: response.payload.agentToken, agentVersion: "test", protocolVersion: 1 });
      assert.equal(broker.status(nodeId).connected, true);
    }
  });
}

test("reinstall refuses unknown and local nodes before issuing credentials", async () => {
  const inventory = validateInventory({ ...inventoryWithRpki([]), nodes: [{ id: "local", name: "Local", transport: "local", routerId: "192.0.2.1" }] });
  const service = new NodeOnboardingService({
    store: { read: async () => inventory }, deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(), controllerPublicKey: () => "",
    makeId: () => { throw new Error("must not generate a new identity"); },
    addEvent: () => { throw new Error("must not record success"); }, getEvents: () => [],
  });
  await assert.rejects(() => service.createReinstallScript("missing"), (error) => error.status === 404);
  await assert.rejects(() => service.createReinstallScript("local"), /本地节点无需重新安装/);
});

test("reinstall API requires login and delivers a script without replacing working credentials", async (context) => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const nodeId = "api_reinstall";
  const inventory = validateInventory({ ...inventoryWithRpki([]), nodes: [{ id: nodeId, name: "API router", transport: "agent", routerId: "192.0.2.1" }] });
  const oldToken = await broker.issueToken(nodeId);
  await broker.register({ nodeId, token: oldToken, agentVersion: "test", protocolVersion: 1 });
  const service = new NodeOnboardingService({
    store: { read: async () => inventory }, deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(), controllerPublicKey: () => "",
    makeId: () => { throw new Error("must reuse identity"); },
    addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId }), getEvents: () => [],
    agentBroker: broker, agentControllerUrl: "https://controller.example",
  });
  let authenticated = false;
  const app = Fastify();
  context.after(() => app.close());
  await app.register(mutationRoutes, {
    authStore: { isAuthenticated: async () => authenticated }, secureCookieSetting: false,
    agentBroker: broker,
    service: {
      createNodeReinstallScript: (id) => service.createReinstallScript(id),
      getNodeSetupScript: (token) => service.getSetupScript(token),
    },
  });
  const url = `/api/nodes/${nodeId}/reinstall-script`;
  assert.equal((await app.inject({ method: "POST", url })).statusCode, 401);
  authenticated = true;
  const response = await app.inject({ method: "POST", url });
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.headers["cache-control"], /no-store/);
  const result = response.json();
  assert.equal(result.nodeId, nodeId);
  assert.equal(broker.authenticate(nodeId, oldToken), true);
  assert.equal(broker.authenticate(nodeId, result.agentToken), true);
  assert.equal(broker.status(nodeId).connected, true);
  authenticated = false;
  const delivery = await app.inject({ method: "GET", url: new URL(result.setupScriptUrl).pathname });
  assert.equal(delivery.statusCode, 200);
  assert.equal(delivery.body, result.script);
});

test("maps a missing global RPKI file validation error to its resource and remedy", () => {
  const requirements = globalRpkiFileRequirements(inventoryWithRpki([globalFileRpki]));
  const raw = "Cannot open file /etc/bird/roa_dn42_v6.conf: No such file or directory";
  const message = onboardingValidationError(requirements, raw);
  assert.match(message, /全节点 RPKI 资源“DN42 ROA”/);
  assert.match(message, /IPV6 ROA 文件：\/etc\/bird\/roa_dn42_v6\.conf/);
  assert.match(message, /请先在目标节点部署并持续更新该文件/);
  assert.match(message, /BIRD 原始错误/);
  assert.equal(onboardingValidationError(requirements, "unrelated failure"), "unrelated failure");
});

test("rejects onboarding before SSH when a global policy depends on scoped RPKI", async t => {
  const run = t.mock.method(nodeProcess, "run", async () => assert.fail("unexpected SSH process"));
  const inventory = validateInventory({
    nodes: [{ id: "existing", name: "Existing", transport: "ssh", sshHost: "existing.example", routerId: "192.0.2.1" }],
    peers: [],
    defines: [],
    functions: [{
      id: "function_rpki",
      nodeIds: null,
      label: "RPKI policy",
      name: "function_rpki",
      source: "function function_rpki() { return roa_check(ROA_DN42_V4, net, bgp_path.last) = ROA_VALID; }",
      enabled: true,
    }],
    filters: [],
    rpki: [{ ...globalFileRpki, nodeIds: ["existing"] }],
    staticProtocols: [],
    sessions: [],
    ibgpDomains: [],
  }, { allowInvalidResourceDependencies: true });
  const service = new NodeOnboardingService({
    store: { read: async () => inventory },
    deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(),
    controllerPublicKey: () => "",
    makeId: () => "unused",
    addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }),
    getEvents: () => [],
  });

  await assert.rejects(
    () => service.test({ name: "New router", transport: "ssh", sshHost: "new.example", sshUser: "birdbox", routerId: "192.0.2.2" }),
    (error) => /作用域不兼容的 RPKI dn42_roa/.test(error.message)
      && /Function function_rpki -> RPKI dn42_roa/.test(error.message),
  );
  assert.equal(run.mock.callCount(), 0);
});

async function offlineRemovalService(inventory) {
  // Forced removal still commits the recovery direction with the inventory.
  // Use the same multi-row CAS as production, even without any remote target.
  const database = new MemoryDatabase();
  await database.createState("inventory", inventory);
  const store = new InventoryStore({
    database, dataDir: "/unused", nodesPath: "/unused/nodes.json", legacySessionPath: "/unused/session.json",
  });
  await store.initialize();
  const deploymentService = new DeploymentService({
    store, database,
    withNodeOperationLock: async (_id, operation) => operation(),
    configForNode: () => assert.fail("offline removal must have no remote targets"),
    emptyConfigForNode: () => assert.fail("offline removal must have no remote targets"),
  });
  await deploymentService.initialize();
  return new NodeOnboardingService({ store, deploymentService, withDeploymentLock: async operation => operation() });
}

test("force-forgetting a node narrows multi-node Filter and RPKI scopes", async () => {
  let inventory = validateInventory({
    nodes: [
      { id: "left", name: "Left", transport: "ssh", sshHost: "left.example", routerId: "192.0.2.1" },
      { id: "right", name: "Right", transport: "ssh", sshHost: "right.example", routerId: "192.0.2.2" },
    ],
    peers: [],
    defines: [],
    functions: [{
      id: "function_shared",
      nodeIds: ["left", "right"],
      label: "Shared RPKI policy",
      name: "function_shared",
      source: "function function_shared() { return roa_check(ROA_SHARED_V4, net, bgp_path.last) = ROA_VALID; }",
      enabled: true,
    }],
    filters: [
      { id: "filter_shared", nodeIds: ["left", "right"], label: "Shared filter", name: "shared_filter", source: "filter shared_filter { if function_shared() then accept; reject; }", enabled: true },
      { id: "filter_left", nodeIds: ["left"], label: "Left filter", name: "left_filter", source: "filter left_filter { accept; }", enabled: true },
      { id: "filter_global", nodeIds: null, label: "Global filter", name: "global_filter", source: "filter global_filter { accept; }", enabled: true },
    ],
    rpki: [
      { ...globalFileRpki, id: "rpki_shared", name: "shared_roa", nodeIds: ["left", "right"], roa4Table: "ROA_SHARED_V4", roa6Table: "ROA_SHARED_V6" },
      { ...globalFileRpki, id: "rpki_left", name: "left_roa", nodeIds: ["left"], roa4Table: "ROA_LEFT_V4", roa6Table: "ROA_LEFT_V6" },
      { ...globalFileRpki, id: "rpki_global", name: "global_roa", nodeIds: null, roa4Table: "ROA_GLOBAL_V4", roa6Table: "ROA_GLOBAL_V6" },
    ],
    staticProtocols: [],
    sessions: [],
    ibgpDomains: [],
  });
  const service = await offlineRemovalService(inventory);
  const result = await service.decommission("left", true);

  assert.deepEqual(result.state.nodes.map((node) => node.id), ["right"]);
  assert.deepEqual(result.state.functions.map((resource) => [resource.id, resource.nodeIds]), [
    ["function_shared", ["right"]],
  ]);
  assert.deepEqual(result.state.filters.map((resource) => [resource.id, resource.nodeIds]), [
    ["filter_shared", ["right"]],
    ["filter_global", null],
  ]);
  assert.deepEqual(result.state.rpki.map((resource) => [resource.id, resource.nodeIds]), [
    ["rpki_shared", ["right"]],
    ["rpki_global", null],
  ]);
});

test("normal node deletion explains OSPF membership before remote cleanup", async () => {
  const nodes = [
    { id: "left", name: "Left", transport: "ssh", sshHost: "left.example", routerId: "192.0.2.1" },
    { id: "right", name: "Right", transport: "ssh", sshHost: "right.example", routerId: "192.0.2.2" },
  ];
  const ospf = normalizeOspfDomain({
    id: "ospf", name: "Core OSPF",
    nodeConfigs: nodes.map((node) => ({ nodeId: node.id, enabled: true, versions: ["ospfv2"], routerId: node.routerId })),
    links: [{ id: "link", fromNodeId: "left", toNodeId: "right", area: "0.0.0.0", localInterface: "eth0", remoteInterface: "eth0" }],
  });
  let inventory = validateInventory({
    version: 28, nodes, peers: [], defines: [], functions: [], filters: [], rpki: [],
    staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [],
    ibgpDomains: [], ospfDomains: [ospf], ospfLayout: {},
  });
  const service = new NodeOnboardingService({
    store: { read: async () => inventory, revisionOf: () => 1, replace: async (_current, replacement) => { inventory = replacement; return replacement; } },
    deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    withDeploymentLock: async (operation) => operation(),
    controllerPublicKey: () => "",
    makeId: () => "unused",
    addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }),
    getEvents: () => [],
  });

  await assert.rejects(() => service.decommission("left", false), /请先从 OSPF 域中移除该节点或删除对应域/);
  assert.deepEqual(inventory.nodes.map((node) => node.id), ["left", "right"]);
});

test("force-forgetting an OSPF node removes virtual links targeting it", async () => {
  const nodes = [
    { id: "left", name: "Left", transport: "ssh", sshHost: "left.example", routerId: "192.0.2.1" },
    { id: "offline", name: "Offline", transport: "agent", routerId: "192.0.2.2" },
  ];
  const ospf = normalizeOspfDomain({
    id: "ospf", name: "Core OSPF",
    nodeConfigs: [
      { nodeId: "left", enabled: true, versions: ["ospfv2"], routerId: "192.0.2.1", areaOptions: { "0.0.0.0": {} }, virtualLinks: [{ id: "192.0.2.2", area: "1.1.1.1" }] },
      { nodeId: "offline", enabled: true, versions: ["ospfv2"], routerId: "192.0.2.2", areaOptions: { "0.0.0.0": {} } },
    ],
    links: [],
  });
  let inventory = validateInventory({
    version: 28, nodes, peers: [], defines: [], functions: [], filters: [], rpki: [],
    staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [],
    ibgpDomains: [], ospfDomains: [ospf], ospfLayout: {},
  });
  const service = await offlineRemovalService(inventory);
  const result = await service.decommission("offline", true);
  assert.equal(result.state.ospfDomains[0]?.nodeConfigs[0]?.virtualLinks?.length, 0);
});

test("forced removal keeps structured OSPF members and virtual links consistent without changing unrelated domains", async () => {
  const nodes = [
    { id: "left", name: "Left", transport: "agent", routerId: "192.0.2.1" },
    { id: "offline", name: "Offline", transport: "agent", routerId: "192.0.2.2" },
  ];
  const member = (nodeId, routerId, neighbor) => ({
    nodeId, routerId, enabled: true, versions: ["ospfv2"], areaOptions: { "0.0.0.0": {} },
    virtualLinks: [{ id: neighbor, area: "1.1.1.1" }],
  });
  const left = member("left", "192.0.2.1", "198.51.100.2");
  const offline = member("offline", "198.51.100.2", "192.0.2.1");
  const domain = toOspfDomainModel(normalizeOspfDomain({
    id: "structured", name: "Structured", nodeConfigs: [left, offline], links: [],
    layout: { left: { x: 0, y: 0 }, offline: { x: 1, y: 1 } },
  }));
  const other = normalizeOspfDomain({ id: "independent", name: "Independent", nodeConfigs: [left], links: [] });
  const inventory = validateInventory({ nodes, ospfDomains: [domain, other] });
  const service = await offlineRemovalService(inventory);
  const result = await service.decommission("offline", true);
  const [updated, unchanged] = validateInventory(result.state).ospfDomains;
  assert.deepEqual(updated.members.map(member => member.nodeId), ["left"]);
  assert.deepEqual(updated.nodeConfigs.map(member => member.nodeId), ["left"]);
  assert.deepEqual(updated.nodeConfigs[0].virtualLinks, []);
  assert.deepEqual(updated.areas.flatMap(area => area.virtualLinks), []);
  assert.equal(Object.hasOwn(updated.layout, "offline"), false);
  assert.deepEqual(unchanged, inventory.ospfDomains[1]);
});

test("force-forgetting an offline iBGP member detaches its domain resources atomically", async () => {
  const nodes = [
    { id: "left", name: "Left", transport: "ssh", sshHost: "left.example", routerId: "192.0.2.1" },
    { id: "offline", name: "Offline", transport: "agent", routerId: "192.0.2.2" },
  ];
  const domain = normalizeIbgpDomain({
    id: "domain", name: "Core", asn: 65000,
    members: [{ nodeId: "left", address: "192.0.2.1" }, { nodeId: "offline", address: "192.0.2.2" }],
    adjacencies: [{ id: "adj", leftNodeId: "left", rightNodeId: "offline", leftSessionId: "left_session", rightSessionId: "offline_session" }],
    layout: { left: { x: 0, y: 0, locked: false }, offline: { x: 100, y: 0, locked: false } },
  });
  const expanded = expandIbgpDomain(domain, nodes);
  let inventory = validateInventory({
    version: 28, nodes, peers: expanded.peers, defines: [], functions: [], filters: [], rpki: [],
    staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: expanded.sessions,
    ibgpDomains: [domain], ospfDomains: [], ospfLayout: {},
  });
  const service = await offlineRemovalService(inventory);
  const result = await service.decommission("offline", true);

  assert.equal(result.forced, true);
  assert.deepEqual(result.state.nodes.map((node) => node.id), ["left"]);
  assert.deepEqual(result.state.ibgpDomains[0]?.members.map((member) => member.nodeId), ["left"]);
  assert.deepEqual(result.state.ibgpDomains[0]?.adjacencies, []);
  assert.deepEqual(result.state.peers, []);
  assert.deepEqual(result.state.sessions, []);
});

test("node decommission acquires the node operation lock before remote cleanup", async () => {
  const nodes = [{ id: "locked", name: "Locked", transport: "agent", routerId: "192.0.2.1", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl" }];
  let inventory = validateInventory({ version: 28, nodes, peers: [], defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [], ibgpDomains: [], ospfDomains: [], ospfLayout: {} });
  const locked = [];
  const database = new MemoryDatabase();
  await database.createState("inventory", inventory);
  const store = new InventoryStore({
    database, dataDir: "/unused", nodesPath: "/unused/nodes.json", legacySessionPath: "/unused/session.json",
  });
  store.replace = async () => assert.fail("unexpected commit");
  const deploymentService = new DeploymentService({
    store, database,
    withNodeOperationLock: async (id, operation) => { locked.push(id); return operation(); },
    configForNode: () => ({ main: "current", resources: [] }),
    emptyConfigForNode: () => ({ main: "", resources: [] }),
    validationError: (_config, diagnostic) => String(diagnostic),
  });
  const service = new NodeOnboardingService({
    store, deploymentService,
    withDeploymentLock: async (operation) => operation(),
    controllerPublicKey: () => "", makeId: () => "unused", addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }), getEvents: () => [],
  });
  await assert.rejects(() => service.decommission("locked", false), /节点删除配置检查失败|Agent/);
  assert.deepEqual(locked, ["locked"]);
});

async function agentOnboarding(t, credentials = new MemoryDatabase()) {
  const broker = new AgentBroker({ database: credentials });
  await broker.initialize();
  const nodeOnboarding = {};
  const h = await setupResourceApi(t, { database: credentials, nodeOnboarding, revokeAgent: id => broker.revokeRemovedNode(id) });
  const service = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock,
    agentBroker: broker, agentControllerUrl: "https://controller.example",
    getEvents: () => [], addEvent: () => {},
  });
  nodeOnboarding.promoteToAgent = service.promoteToAgent.bind(service);
  nodeOnboarding.createReinstallScript = service.createReinstallScript.bind(service);
  nodeOnboarding.createAgentUpgradeScript = service.createAgentUpgradeScript.bind(service);
  return { ...h, service, broker };
}

test("script downloads expire after fifteen minutes even if used shortly before expiry", async t => {
  const { service } = await agentOnboarding(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const { payload } = await service.createSetupScript({ id: "another", name: "New", routerId: "192.0.2.99" });
  const token = new URL(payload.setupScriptUrl).pathname.split("/").at(-1);
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(await service.getSetupScript(token), payload.script);
  t.mock.timers.tick(1);
  await assert.rejects(service.getSetupScript(token), { status: 404 });
});

test("a busy node rejects rotation while reinstall preserves downloads and rotation invalidates old links", async t => {
  const { broker, coordinator, service, store } = await agentOnboarding(t);
  const node = (await store.read()).nodes[0];
  const issue = () => service.createSetupScript({ ...node, rotateCredential: true });
  const delivery = response => service.getSetupScript(new URL(response.payload.setupScriptUrl).pathname.split("/").at(-1));
  const first = await issue();
  await broker.register({ nodeId: node.id, token: first.payload.agentToken, agentVersion: "test", protocolVersion: 1 });
  await coordinator.withRuntimeLock(node.id, async () => {
    await assert.rejects(issue(), { code: "TASK_BUSY" });
    assert.equal(broker.status(node.id).connected, true);
  });
  const reinstall = await service.createReinstallScript(node.id);
  assert.equal(await delivery(first), first.payload.script);
  assert.equal(await delivery(reinstall), reinstall.payload.script);
  const rotated = await issue();
  await assert.rejects(delivery(first), { status: 404 });
  await assert.rejects(delivery(reinstall), { status: 404 });
  assert.equal(await delivery(rotated), rotated.payload.script);
  await service.decommission(node.id, true);
  await assert.rejects(delivery(rotated), { status: 404 });
  assert.equal(broker.hasCredential(node.id), false);
});

test("failed Agent creation publishes no new credential and keeps existing setup credentials", async t => {
  const { broker, store, service } = await agentOnboarding(t);
  const node = { id: "new_agent", name: "New Agent", routerId: "192.0.2.77", transport: "agent" };
  t.mock.method(store, "replace", async () => { throw new Error("inventory write failed"); });
  await assert.rejects(service.create(node), /inventory write failed/);
  assert.equal(broker.hasCredential(node.id), false);
  const token = await broker.issueToken(node.id);
  await assert.rejects(service.create(node), /inventory write failed/);
  assert.equal(broker.authenticate(node.id, token), true);
  assert.equal((await store.read()).nodes.length, 2);
});

test("an SSH promotion refuses a stale operator review before any remote action, even if only the SSH host changed", async t => {
  const { broker, service, store, calls, outputs, request } = await agentOnboarding(t);
  await store.mutate(draft => {
    Object.assign(draft.nodes[0], { transport: "ssh", sshHost: "before.example", sshPort: 22, sshUser: "birdbox", sshIdentity: "managed" });
  });
  const inventoryRevision = store.revisionOf(await store.read());
  const token = (await service.createAgentUpgradeScript("one")).payload.agentToken;
  await broker.register({ nodeId: "one", token, agentVersion: "test", protocolVersion: 1 });
  await store.mutate(draft => { draft.nodes[0].sshHost = "after.example"; });
  for (const value of [inventoryRevision, null, String(inventoryRevision + 1)]) {
    const response = await request("POST", "/api/nodes/one/promote-agent", { inventoryRevision: value });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "STATE_CONFLICT");
  }
  assert.deepEqual(calls, []);
  const current = await store.read();
  assert.equal(current.nodes[0].transport, "ssh");
  assert.equal(current.nodes[0].sshHost, "after.example");
  outputs.set("one:bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
  for (const suffix of ["agent-upgrade-script", "reinstall-script"]) {
    const stale = await request("POST", "/api/nodes/one/" + suffix, { inventoryRevision });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, "STATE_CONFLICT");
    assert.equal(broker.authenticate("one", token), true);
    assert.ok(broker.currentRegistration("one"));
  }
  const changed = await request("POST", "/api/nodes/one/promote-agent", { inventoryRevision: store.revisionOf(current) });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().code, "AGENT_MIGRATION_TARGET_CHANGED");
  assert.deepEqual(calls, []);
  const unbound = await broker.issueToken("one");
  await broker.register({ nodeId: "one", token: unbound, agentVersion: "old", protocolVersion: 1 });
  await assert.rejects(service.promoteToAgent("one"), { code: "AGENT_MIGRATION_TARGET_CHANGED" });
  assert.deepEqual(calls, []);
  const fresh = (await service.createAgentUpgradeScript("one")).payload.agentToken;
  await broker.register({ nodeId: "one", token: fresh, agentVersion: "test", protocolVersion: 1 });
  const promoted = await request("POST", "/api/nodes/one/promote-agent", { inventoryRevision: store.revisionOf(current) });
  assert.equal(promoted.statusCode, 200);
  assert.equal(promoted.json().node.transport, "agent");
  assert.deepEqual(calls.map(call => call.method), ["bird.access", "bird.inspect", "bird.stage", "bird.apply"]);
});

test("promotion is based on a single locked inventory snapshot and is idempotent for Agents", async t => {
  const { broker, store, service, calls, outputs } = await agentOnboarding(t);
  outputs.set("one:bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
  await store.mutate(draft => {
    Object.assign(draft.nodes[0], { transport: "ssh", sshHost: "router.example", sshPort: 22, sshUser: "birdbox", sshIdentity: "managed" });
  });
  const token = (await service.createAgentUpgradeScript("one")).payload.agentToken;
  await broker.register({ nodeId: "one", token, agentVersion: "test", protocolVersion: 1 });
  const first = await service.promoteToAgent("one");
  assert.equal(first.payload.deployment.applied, true);
  assert.equal(first.payload.node.transport, "agent");
  assert.equal(first.payload.node.sshHost, null);
  assert.deepEqual(calls.map(call => call.method), ["bird.access", "bird.inspect", "bird.stage", "bird.apply"]);
  const second = await service.promoteToAgent("one");
  assert.equal(second.payload.deployment.applied, false);
  assert.equal(calls.length, 4);
});

test("committed removal blocks all credentials and pending polls during a credential database failure", async t => {
  const credentials = new MemoryDatabase();
  const { broker, service, store, deploymentService } = await agentOnboarding(t, credentials);
  const node = (await store.read()).nodes[0];
  const first = (await service.createSetupScript({ ...node, rotateCredential: true })).payload;
  const other = (await service.createReinstallScript(node.id)).payload;
  await broker.register({ nodeId: node.id, token: first.agentToken, agentVersion: "test", protocolVersion: 1 });
  const pending = broker.poll(node.id, first.agentToken, 5000);
  const write = credentials.mutateState.bind(credentials);
  const failure = t.mock.method(credentials, "mutateState", async (key, ...args) => {
    if (key === "agent_credentials") throw new Error("write unavailable");
    return write(key, ...args);
  });
  await assert.rejects(service.decommission(node.id, true), { code: "DEPLOYMENT_CLEANUP_PENDING" });
  assert.equal(await pending, null);
  assert.equal(broker.status(node.id), null);
  assert.equal(broker.hasCredential(node.id), false);
  for (const delivery of [first, other]) {
    assert.equal(broker.authenticate(node.id, delivery.agentToken), false);
    await assert.rejects(service.getSetupScript(new URL(delivery.setupScriptUrl).pathname.split("/").at(-1)), { status: 404 });
  }
  await assert.rejects(broker.issueToken(node.id), { code: "DEPLOYMENT_RECOVERY_PENDING" });
  failure.mock.restore();
  await deploymentService.recover();
  const reloaded = new AgentBroker({ database: credentials });
  await reloaded.initialize();
  assert.equal(reloaded.authenticate(node.id, first.agentToken), false);
  assert.equal(reloaded.authenticate(node.id, other.agentToken), false);
  const fresh = await broker.issueToken(node.id);
  assert.equal(broker.authenticate(node.id, fresh), true);
  assert.equal(broker.authenticate(node.id, first.agentToken), false);
});

test("omitting the default Agent transport retains the identity and credential from setup", async t => {
  const { service, broker } = await agentOnboarding(t);
  const node = { name: "Added", id: "default_agent", routerId: "192.0.2.3" };
  const { payload: setup } = await service.createSetupScript(node);
  const { payload: created } = await service.create(node);
  assert.equal(created.node.transport, "agent");
  assert.equal(created.node.id, setup.nodeId);
  assert.equal(created.agentToken, undefined);
  assert.equal(broker.authenticate(created.node.id, setup.agentToken), true);
});

for (const committed of [false, true]) {
  test(`new Agent credentials and inventory persist together despite a lost database reply (committed: ${committed})`, async t => {
    const { broker, database, service, store } = await agentOnboarding(t);
    const node = { id: "unregistered", name: "Unregistered", routerId: "192.0.2.88", transport: "agent" };
    const replace = database.replaceState.bind(database);
    const writes = [];
    t.mock.method(database, "replaceState", async (key, revision, value, ...paired) => {
      writes.push([key, ...paired.map(item => item.key)]);
      if (committed) await replace(key, revision, value, ...paired);
      throw new Error("lost acknowledgement");
    });
    const operation = service.create(node);
    let token;
    if (committed) {
      const response = await operation;
      assert.equal(response.status, 201);
      token = response.payload.agentToken;
      assert.ok(token);
      assert.equal(broker.authenticate(node.id, token), true);
      assert.ok(!JSON.stringify((await database.readState("agent_credentials")).value).includes(token));
    } else {
      await assert.rejects(operation, /lost acknowledgement/);
      assert.equal(broker.hasCredential(node.id), false);
    }
    const restarted = new AgentBroker({ database });
    await restarted.initialize();
    assert.deepEqual(writes, [["inventory", "agent_credentials", "inventory_bird_history", "inventory_bird_history_0"]]);
    assert.equal((await store.birdHistory.list()).length, Number(committed));
    if (committed) assert.ok(!JSON.stringify(await database.readState("inventory_bird_history_0")).includes(token));
    assert.equal((await store.read()).nodes.some(item => item.id === node.id), committed);
    assert.equal(restarted.hasCredential(node.id), committed);
    if (token) assert.ok(restarted.authenticate(node.id, token));
  });
}

test("onboarding rejects colliding paths before rotating an existing token or accepting an Agent", async t => {
  const { broker, service } = await agentOnboarding(t);
  const node = { id: "protected", name: "Protected", routerId: "192.0.2.99", transport: "agent" };
  const token = await broker.issueToken(node.id);
  for (const generatedConfigPath of [
    "/etc/bird/bird.conf", "/run/bird/bird.ctl", "/etc/birdbox/agent.env", "/etc/birdbox-agent.env", "/usr/local/bin/birdbox-agent", "/usr/local/bin/birdbox-agent.prev",
    "/etc/birdbox/source-policy-rules.json", "/etc/birdbox-source-policy-rules.json",
  ]) {
    await assert.rejects(service.createSetupScript({ ...node, generatedConfigPath, rotateCredential: true }), { status: 400 });
    await assert.rejects(service.create({ ...node, generatedConfigPath }), { status: 400 });
    assert.ok(broker.authenticate(node.id, token));
  }
  const generatedConfigPath = "/var/lib/birdbox/generated.conf";
  for (const mainConfigPath of [generatedConfigPath + ".candidate", generatedConfigPath + ".rollback.json"]) {
    const input = { ...node, generatedConfigPath, mainConfigPath };
    await assert.rejects(service.createSetupScript({ ...input, rotateCredential: true }), { status: 400 });
    await assert.rejects(service.create(input), { status: 400 });
    assert.ok(broker.authenticate(node.id, token));
  }
});

test("Agent installers check dependencies and BIRD before replacing any program, service or credential", async t => {
  const { store, service } = await agentOnboarding(t);
  await store.mutate(draft => draft.rpki.push(structuredClone(globalFileRpki)));
  const { payload } = await service.createSetupScript({ id: "script", name: "Script", routerId: "192.0.2.77" });
  const { script } = payload;
  const sequence = [
    "RPKI_MISSING=0", 'test -f "$MAIN_CONFIG"', 'test -S "$SOCKET_PATH"', 'download "$AGENT_URL"',
    "Agent 下载校验失败", 'chmod 0755 "$TMP"', 'chmod 0600 "$ENV_TMP"',
    "has_active_include() {", 'birdc -s "$SOCKET_PATH" \'configure check\'',
    'mv -f "$TMP" /usr/local/bin/birdbox-agent', 'mv -f "$ENV_TMP" "$ENV_FILE"', 'mv -f "$SERVICE_TMP" "$SERVICE"',
    "systemctl restart birdbox-agent",
  ];
  let previous = -1;
  for (const line of sequence) {
    const offset = script.indexOf(line);
    assert.ok(offset > previous, line);
    previous = offset;
  }
  assert.match(script, /restore_main_config\(\)/);
  assert.match(script, /trap 'cleanup' 0/);
  assert.match(script, /ENV_FILE=\/etc\/birdbox-agent\.env/);
  assert.doesNotMatch(script, /ln -sfn|chmod 0750 "\$CONFIG_DIR"|chmod 0640 "\$GENERATED_CONFIG"/);
  const syntax = await shellSyntax(script);
  assert.equal(syntax.code, 0, syntax.stderr);
  const procd = script.split("<<'BIRDBOX_PROCD'\n")[1]?.split("\nBIRDBOX_PROCD")[0];
  assert.ok(procd);
  assert.match(procd, /BIRDBOX_CONTROLLER_CA_FILE="\$\{BIRDBOX_CONTROLLER_CA_FILE:-\}"/);
  assert.equal((await shellSyntax(procd)).code, 0);
});

test("a stale node editor cannot force deletion after the inventory changes", async t => {
  const h = await agentOnboarding(t);
  const inventoryRevision = h.store.revisionOf(await h.store.read());
  await h.store.mutate(draft => { draft.nodes[0].name = "Another operator"; });
  await assert.rejects(h.service.decommission("one", true, { inventoryRevision }), { status: 409, code: "STATE_CONFLICT" });
  assert.equal((await h.store.read()).nodes[0].name, "Another operator");
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.deepEqual(h.calls, []);
});

test("Agent preview expiry is checked after a delayed inventory read and before committing", async t => {
  const h = await agentOnboarding(t);
  const { node } = await registerNewAgent(h);
  const { onboardingPreviewId } = (await h.service.test(node)).payload;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const read = h.store.read.bind(h.store);
  const latest = await read();
  t.mock.method(h.store, "read", async () => {
    t.mock.timers.tick(5 * 60_000 + 1);
    return latest;
  });
  t.mock.method(h.broker, "status", () => ({ connected: true }));
  const apply = t.mock.method(h.deploymentService, "applyPrepared", async () => assert.fail("expired preview"));
  await assert.rejects(h.service.create({ ...node, onboardingPreviewId }), { code: "ONBOARDING_PREVIEW_STALE" });
  assert.equal(apply.mock.callCount(), 0);
});
