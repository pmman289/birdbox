import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import test from "node:test";
import { nodeController } from "./helpers/node-controller.js";
const { validateInventory } = await import("../src/bird.js");

const inventory = () => validateInventory({
  nodes: [{ id: "local", name: "Test node", transport: "local", routerId: "192.0.2.1", listenPort: 11790 }],
  peers: [{ id: "peer", nodeId: "local", name: "Test peer", address: "192.0.2.2", asn: 65002, port: 179 }],
  defines: [
    { id: "exports", nodeIds: null, label: "Exports", name: "TEST_EXPORTS", type: "cidr4", entries: ["198.51.100.0/24"] },
    { id: "statics", nodeIds: ["local"], label: "Static", name: "STATIC_ROUTES", type: "cidr4", entries: ["192.0.2.0/24"] },
  ],
  sessions: [{
    id: "session", nodeId: "local", peerId: "peer", protocolName: "test_bgp",
    localAddress: "192.0.2.1", localAsn: 65001, localPort: 11790,
    exportDefineId: "exports", enabled: true, bgp: { password: 'fixture-only"suffix' },
  }],
});

function runtime({ command }) {
  if (command.includes('show protocols all "test_bgp"')) return {
    stdout: "1002-test_bgp BGP\n BGP state: Established\n1002-other BGP\n BGP state: Idle",
  };
  if (command.includes("master6 for")) return { stdout: "Table master6:\n2001:db8::/32 unicast\n via 2001:db8::2 on eth1" };
  if (command.includes("master4 for")) return { stdout: "Table master4:\n203.0.113.0/24 unicast\n via 192.0.2.2 on eth0" };
  if (command.includes("protocol test_bgp all")) return { stdout: "Table master4:\n203.0.113.0/24 unicast\n BGP.as_path: 65002" };
  if (command.includes("export test_bgp all")) return { stdout: "Table master4:\n198.51.100.0/24 unicast" };
}

test("a detached caller retains the controller's test transport even across lazy HTTP injection", async t => {
  const caller = new AsyncResource("detached-request");
  t.after(() => caller.emitDestroy());
  const h = await nodeController(t, { inventory: inventory(), respond: runtime });
  const result = await caller.runInAsyncScope(() => h.request("GET", "/api/sessions/session/protocol"));
  assert.equal(result.body.ok, true);
  assert.match(result.body.output, /Established/);
  assert.ok(h.calls.some(call => call.command.includes('show protocols all "test_bgp"')));
});

test("targeted reads distinguish a valid empty table, malformed output and inline forwarding information", async t => {
  let stdout = "0001 BIRD 2.17 ready.\n1007-Table master4:\n0000";
  const { request } = await nodeController(t, {
    inventory: inventory(), respond: ({ command }) => command.includes("master4 for") ? { stdout } : undefined,
  });
  const lookup = async () => (await request("GET", "/api/nodes/local/route-path?target=203.0.113.5")).body;
  assert.equal((await lookup()).status, "no_match");
  for (stdout of ["Table master4:\n???", "Table master6:\n203.0.113.0/24 unicast", "Table master4:\n203.0.113.0/99 invalid"]) {
    const path = await lookup();
    assert.equal(path.status, "unparsed");
    assert.equal(path.reachable, false);
    assert.deepEqual(path.routes, []);
    const result = await request("GET", "/api/sessions/session/routes?family=ipv4&direction=export&view=table&target=203.0.113.5");
    assert.equal(result.status, 502);
  }
  stdout = "203.0.113.0/24 via 192.0.2.2 on eth0 [static1 12:00] * (100)";
  assert.deepEqual((await lookup()).routes[0].nextHops, [{ address: "192.0.2.2", interface: "eth0" }]);
  stdout = "203.0.113.0/24 dev eth1 [direct1 12:00] * (240)";
  assert.deepEqual((await lookup()).routes[0].nextHops, [{ address: null, interface: "eth1" }]);
});

test("authenticated runtime reads isolate verbose protocol blocks, redact config and map route directions", async t => {
  const { request, calls } = await nodeController(t, { inventory: inventory(), respond: runtime });
  const current = await request("GET", "/api/nodes/local/runtime");
  assert.equal(current.status, 200);
  assert.equal(current.body.sessions[0].bgp.password, "********");
  assert.doesNotMatch(JSON.stringify(current.body), /fixture-only|suffix/);
  const protocol = await request("GET", "/api/sessions/session/protocol");
  assert.equal(protocol.body.ok, true);
  assert.match(protocol.body.output, /Established/);
  assert.doesNotMatch(protocol.body.output, /other/);
  const routes = direction => request("GET", "/api/sessions/session/routes?family=ipv4&direction=" + direction);
  const imported = (await routes("import")).body;
  assert.match(imported.routes[0].details, /BGP\.as_path: 65002/);
  assert.equal((await routes("export")).body.routes[0].prefix, "198.51.100.0/24");
  assert.equal((await routes("unknown")).status, 400);
  for (const [target, address, iface] of [["203.0.113.5", "192.0.2.2", "eth0"], ["2001:db8::5", "2001:db8::2", "eth1"]]) {
    const path = await request("GET", "/api/nodes/local/route-path?target=" + target);
    assert.deepEqual(path.body.routes[0].nextHops, [{ address, interface: iface }]);
  }
  assert.equal((await request("GET", "/api/nodes/local/route-path?target=invalid")).status, 400);
  for (const action of ["disable", "enable"]) {
    const changed = await request("POST", "/api/sessions/session/control", { action });
    assert.equal(changed.status, 200);
    assert.ok(calls.some(call => call.command.includes(action + " test_bgp")));
  }
  assert.ok(calls.every(call => call.executable === "bash"));
});

test("a Define edit updates its session only after validation and restores the prior revision on failure", async t => {
  let rejectApply = false;
  const h = await nodeController(t, { inventory: inventory(), respond(call) {
    if (rejectApply && call.command.includes('copy_path "$main.candidate" "$main"')) {
      throw Object.assign(new Error("fixture"), { code: 1, stderr: "configure failed" });
    }
  } });
  const update = entries => h.request("PUT", "/api/defines/exports", { entries });
  const success = await update("203.0.113.0/24");
  assert.equal(success.status, 200);
  assert.deepEqual(success.body.deployment.sessions.map(item => item.id), ["session"]);
  assert.ok(h.calls.some(call => call.input?.includes("203.0.113.0/24")));
  assert.ok(h.calls.every(call => !call.command.includes("fixture-only")));
  const before = h.calls.length;
  assert.equal((await update(["203.0.113.0/24", "203.0.113.0/24"])).status, 400);
  assert.equal(h.calls.length, before);
  rejectApply = true;
  const failure = await update("192.0.2.0/24");
  assert.equal(failure.status, 502);
  assert.ok(h.calls.some(call => call.command.includes('do restore_path "$active" "$active.rollback"')));
  assert.equal(failure.body.deployment.rollback.succeeded, true);
  const after = await h.request("GET", "/api/dashboard");
  assert.deepEqual(after.body.inventory.defines[0].entries, ["203.0.113.0/24"]);
  assert.equal(after.body.inventoryRevision, success.body.inventoryRevision);
});

test("OSPF render is local, preview validates the rendered bytes and static dependencies follow edited prefixes", async t => {
  const h = await nodeController(t, { inventory: inventory() });
  const domain = { id: "lab", name: "Lab", nodeConfigs: [
    { nodeId: "local", enabled: true, versions: ["ospfv2"], routerId: "192.0.2.1",
      areaOptions: { "0.0.0.0": {} }, exportPolicies: { ospfv2: { mode: "form", formAction: "all", steps: [], filterId: null } } },
  ], links: [] };
  const local = await h.request("POST", "/api/ospf/render", domain);
  assert.equal(local.status, 200);
  assert.match(local.body.configs[0].config, /protocol ospf v2/);
  assert.equal(h.calls.length, 0);
  const preview = await h.request("POST", "/api/ospf/preview", domain);
  assert.equal(preview.body.valid, true);
  assert.equal(preview.body.configs[0].config, local.body.configs[0].config);
  assert.ok(h.calls.some(call => call.command.includes("bird -p -c")));
  assert.deepEqual((await h.request("GET", "/api/ospf")).body.domains, []);
  const created = await h.request("POST", "/api/statics", {
    nodeId: "local", label: "Test Static", name: "test_static", family: "ipv4",
    defineId: "statics", action: "reject", routeActions: { "192.0.2.0/24": "blackhole" },
    import: "none", export: "all", raw: "", enabled: true,
  });
  assert.equal(created.status, 201);
  const changed = await h.request("PUT", "/api/defines/statics", { entries: ["203.0.113.0/24", "198.51.100.0/24+"] });
  assert.deepEqual(changed.body.inventory.staticProtocols[0].routeActions, { "203.0.113.0/24": "reject" });
  assert.equal((await h.request("DELETE", "/api/defines/statics")).status, 409);
});

test("targeted export diagnosis scopes both reads to the saved channel and validates the family", async t => {
  const { request, calls } = await nodeController(t, { inventory: inventory(), respond: runtime });
  const path = "/api/sessions/session/routes?family=ipv4&direction=export";
  for (const view of ["table", "protocol"]) {
    const result = await request("GET", path + "&target=203.0.113.5&view=" + view);
    assert.equal(result.status, 200);
    assert.equal(result.body.lookup.view, view);
    assert.equal(result.body.lookup.target, "203.0.113.5");
    assert.equal(result.body.table, "master4");
    assert.equal(result.body.routes[0].prefix, "203.0.113.0/24");
  }
  assert.ok(calls.some(call => call.command.includes("master4 for 203.0.113.5 all")));
  assert.ok(calls.some(call => call.command.includes("master4 for 203.0.113.5 export test_bgp all")));
  for (const extra of ["&view=table", "&target=2001:db8::1", "&target=invalid", "&view=unknown"]) {
    assert.equal((await request("GET", path + extra)).status, 400);
  }
});
