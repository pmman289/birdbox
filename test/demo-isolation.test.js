import { testIdentity } from "./helpers/test-identity.js";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import { demoAdapters, demoSettings, prepareDemo } from "../scripts/demo-controller.js";
import { demoInventory } from "../scripts/demo-inventory.js";
import { validateInventory } from "../src/bird.js";
import { startController } from "../src/controller.js";
import { MemoryDatabase } from "../src/database.js";
import { redactInventory } from "../src/inventory-redaction.js";
import { ospfProtocolName } from "../src/ospf.js";

const fixture = JSON.parse(await readFile(new URL("../scripts/fixtures/ospf-demo.json", import.meta.url)));

test("demo settings cannot inherit production keys, setup tokens, listeners or proxy trust", () => {
  const { settings } = demoSettings("/tmp/demo", {
    BIRDBOX_HOST: "0.0.0.0", BIRDBOX_DATA_DIR: "/other", BIRDBOX_SSH_KEY_PATH: "/other/key",
    BIRDBOX_PORT: "12345", BIRDBOX_SETUP_TOKEN: "test", BIRDBOX_TRUST_PROXY: "true",
  });
  assert.equal(settings.host, "127.0.0.1");
  assert.equal(settings.port, 31000);
  assert.equal(settings.controllerSshKeyPath, "/tmp/demo/ssh/id_ed25519");
  assert.equal(settings.trustProxy, false);
  assert.equal(settings.setupToken, null);
  assert.throws(() => demoSettings("/tmp/demo", { BIRDBOX_DEMO_HOST: "0.0.0.0" }), /BIRDBOX_DEMO_PASSWORD/);
  assert.throws(() => demoSettings("/tmp/demo", { BIRDBOX_DEMO_PUBLIC_URL: "https://demo.example" }), /BIRDBOX_DEMO_PASSWORD/);
  const custom = demoSettings("/tmp/demo", { BIRDBOX_DEMO_HOST: "::", BIRDBOX_DEMO_PASSWORD: "custom-test-password" });
  assert.equal(custom.settings.host, "::");
  assert.equal(custom.password, "custom-test-password");
});

test("static demo snapshots keep edits and can be loaded twice without duplicating sample resources", () => {
  const original = structuredClone(fixture);
  const inventory = demoInventory(fixture);
  assert.ok(inventory.staticProtocols.length > 28);
  assert.ok(inventory.ibgpDomains.length);
  const unconfigured = inventory.peers.find(peer => peer.id === "demo_ebgp_v6");
  assert.equal(unconfigured.nodeId, "core_a");
  assert.equal(unconfigured.address, "2001:db8:1::99");
  assert.equal(inventory.sessions.some(session => session.peerId === unconfigured.id), false);
  const saved = redactInventory(inventory);
  saved.nodes[0].name = "Edited";
  const snapshot = structuredClone(saved);
  const reloaded = demoInventory(fixture, saved);
  assert.deepEqual(reloaded.staticProtocols, inventory.staticProtocols);
  assert.equal(reloaded.nodes[0].name, "Edited");
  assert.deepEqual(reloaded.ibgpDomains, inventory.ibgpDomains);
  assert.deepEqual(reloaded.peers, inventory.peers);
  assert.deepEqual(saved, snapshot);
  assert.deepEqual(fixture, original);
});

test("simulations track committed snapshots without reaching real SSH, local or IRR transports", async t => {
  let current = validateInventory(fixture);
  const adapters = demoAdapters(current);
  const database = new MemoryDatabase();
  const broker = adapters.createAgentBroker({ database }, { read: async () => current });
  t.after(() => broker.close());
  for (const name of ["bash", "ssh"]) await assert.rejects(adapters.runNodeProcess(name), /不执行/);
  await assert.rejects(adapters.resolveIrr({}), { code: "DEMO_IRR_DISABLED" });
  const domain = current.ospfDomains[0];
  const ospf = await broker.dispatch("core_a", "bird.ospf", {
    v2: ospfProtocolName(domain, "ospfv2"), v3: ospfProtocolName(domain, "ospfv3"),
  });
  assert.equal(ospf.ok, true);
  assert.match(ospf.stdout, /Full\/PtP/);
  const query = () => broker.dispatch("core_a", "bird.routes", { protocolName: "demo_static4", table: "business4" });
  assert.doesNotMatch((await query()).stdout, /198\.51\.100\.0\/24/);
  current = demoInventory(fixture);
  assert.match((await query()).stdout, /198\.51\.100\.0\/24 unicast/);
  assert.equal((await broker.dispatch("unknown", "bird.apply")).ok, false);
});

test("a prepared demo has no open setup window and cleans its private identity on shutdown", async () => {
  const password = "sandbox-acceptance-password";
  const { options, clean, hint } = await prepareDemo(demoInventory(fixture), { BIRDBOX_DEMO_PASSWORD: password });
  let server;
  try {
    assert.ok(!hint.includes(password));
    server = await startController({
        ...options,
        settings: { ...options.settings, port: 0 },
        adapters: { ...options.adapters, runSshKeygen: testIdentity(options.settings.controllerSshDirectory) },
      });
    const post = (path, data) => fetch(server.address + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });
    const setup = await post("/api/auth/setup", { password, confirmation: password });
    assert.equal(setup.status, 409);
    const response = await post("/api/auth/login", { password });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie").split(";", 1)[0];
    const dashboard = await fetch(server.address + "/api/dashboard", { headers: { cookie } });
    assert.equal(dashboard.status, 200);
    assert.ok((await dashboard.json()).inventory.staticProtocols.length > 28);
    assert.ok((await stat(options.settings.controllerSshKeyPath)).isFile());
  } finally {
    try { await server?.close(); } finally { await clean(); }
  }
  await assert.rejects(stat(options.settings.dataDirectory), { code: "ENOENT" });
});

test("demo Kernel displays the same set transferred through Pipe and counted in protocol status", async t => {
  const current = demoInventory(fixture);
  const broker = demoAdapters(current).createAgentBroker({ database: new MemoryDatabase() }, { read: async () => current });
  t.after(() => broker.close());
  const kernel = current.kernelProtocols.find(item => item.id === "demo_kernel_business");
  kernel.tables.ipv4 = { name: "acceptance4", source: "managed" };
  const pipe = current.pipeProtocols.find(item => item.id === "demo_pipe4");
  pipe.peerTable = { name: "acceptance4", source: "existing" };
  const params = { protocolName: kernel.name + "4", table: "acceptance4", direction: "export" };
  const routes = async target => (await broker.dispatch("core_a", "bird.routes", { ...params, target })).stdout;
  const status = (await broker.dispatch("core_a", "bird.protocol", params)).stdout;
  const detail = await routes();
  assert.ok(detail.includes("198.51.100.0/24"));
  assert.equal(Number(status.match(/(\d+) exported/)[1]), detail.match(/^\S+\/\d+ /gm).length);
  assert.doesNotMatch(await routes("100.64.77.1"), /^\S+\/\d+ /m);
  pipe.exportPolicy.formAction = "none";
  assert.doesNotMatch(await routes(), /198\.51\.100\.0\/24/);
});
