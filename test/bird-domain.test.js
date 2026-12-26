import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { locateStaticRouteDiagnostic, renderBirdConfig, renderBirdConfigBundle, validateInventory } from "../src/bird.js";
import { knownPipeTables } from "../src/bird-pipe.js";
import { configBundleForNode, configForNode } from "../src/inventory-domain.js";
import { nativeBirdSkipReason, parseBirdConfig } from "./helpers/native-bird.js";

const left = { id: "left", name: "Left", transport: "local", routerId: "192.0.2.1" };
const right = { id: "right", name: "Right", transport: "agent", routerId: "192.0.2.2" };
const peer = { id: "upstream", nodeId: "left", name: "Upstream", address: "192.0.2.3", asn: 64513 };
const session = {
  id: "session", nodeId: "left", peerId: "upstream", protocolName: "upstream_bgp", localAsn: 64512,
};
const table4 = { name: "business4", source: "managed" };
const table6 = { name: "business6", source: "managed" };
const pipe = {
  id: "transfer", name: "transfer4", nodeIds: ["left"], family: "ipv4", peerTable: table4,
};

test("inventory and standalone rendering reject the same BGP endpoint and table mismatches", () => {
  const check = (remote, connection, message) => {
    assert.throws(() => validateInventory({ nodes: [left], peers: [remote], sessions: [connection] }), message);
    assert.throws(() => renderBirdConfig(left, [remote], [connection]), message);
  };
  check(peer, { ...session, bgp: { rrClient: true } }, /Route Reflector/);
  check({ ...peer, address: "2001:db8::1" }, { ...session, localAddress: "2001:0db8:0:0::1" }, /两端地址不能相同/);
  check({ ...peer, address: "fe80::1%eth0%eth1" }, session, /IPv6 Scope 接口不合法/);
  check({ ...peer, address: "fe80::2%eth1" }, {
    ...session, bgp: { connectionMode: "direct", interface: "eth2" },
  }, /Peer Scope 与 Interface/);
  check(peer, { ...session, channels: { ipv4: { table: "master6" } } }, /master6/);
  check(peer, { ...session, channels: { ipv4: { table: "duplicate" }, ipv6: { table: "duplicate" } } }, /地址族冲突/);
  assert.doesNotThrow(() => validateInventory({
    nodes: [left], peers: [peer], sessions: [{ ...session, channels: { ipv4: { igpTable: "master6" } } }],
  }));
});

test("routing tables bind one family per node, including external Pipe references and dedicated ROA tables", () => {
  const input = {
    nodes: [left, right], peers: [peer],
    sessions: [{ ...session, channels: { ipv4: { table: "business4" } } }],
    pipeProtocols: [
      { ...pipe, peerTable: { name: "external4" } },
      { ...pipe, id: "other", name: "other", nodeIds: ["right"], family: "ipv6" },
    ],
  };
  const state = validateInventory(input);
  const suggestions = knownPipeTables(state);
  assert.deepEqual(suggestions.filter((ref) => ref.name === "business4").map((ref) => [ref.nodeId, ref.family, ref.source]),
    [["left", "ipv4", "existing"], ["right", "ipv6", "managed"]]);
  assert.ok(suggestions.some((ref) => ref.name === "external4" && ref.source === "existing"));
  assert.throws(() => validateInventory({ ...input, pipeProtocols: [{ ...pipe, family: "ipv6" }] }), /地址族冲突/);
  assert.throws(() => validateInventory({ ...input, rpki: [{
    id: "rtr", name: "rtr_data", sourceType: "server", remote: "192.0.2.5", roa4Table: "business4",
  }] }), /全局标识符冲突/);
  assert.throws(() => validateInventory({ ...input, pipeProtocols: [{ ...pipe, peerTable: { name: "upstream_bgp" } }] }), /全局标识符冲突/);
});

test("explicit source-policy IDs never bind another node's homonymous Define", () => {
  const input = {
    nodes: [left, right],
    defines: [left, right].map(({ id }) => ({
      id: `prefix_${id}`, nodeIds: [id], label: "Internal", name: "INTERNAL4", type: "cidr4", entries: ["192.0.2.0/24"],
    })),
    sourcePolicies: [{
      id: "mapping", label: "Mapping", nodeIds: ["left"], internalDefineIds: ["prefix_right"],
      groups: [{ egressAddress: "192.0.2.3", sources: ["198.51.100.0/24"] }],
    }],
  };
  assert.throws(() => validateInventory(input), /SourcePolicy Mapping -> Define INTERNAL4/);
  input.sourcePolicies[0].internalDefineIds = ["prefix_left"];
  assert.match(configForNode(validateInventory(input), left), /if net ~ INTERNAL4 then accept/);
});

test("dependency diagnostics retain explicit Filter and protocol selection through transitive ROA checks", () => {
  assert.throws(() => validateInventory({
    nodes: [left],
    pipeProtocols: [{ ...pipe, exportPolicy: { mode: "custom", filterId: "imported" } }],
    filters: [{ id: "imported", name: "export_valid", source: "filter export_valid { if valid_roa() then accept; reject; }" }],
    functions: [{ id: "valid", name: "valid_roa", source: "function valid_roa() { return roa_check(ROA_EXAMPLE, net, 64512) = ROA_VALID; }" }],
    rpki: [{ id: "roas", name: "cache_example", sourceType: "server", remote: "192.0.2.5", roa4Table: "ROA_EXAMPLE", enabled: false }],
  }), /Pipe transfer4 -> Filter export_valid -> Function valid_roa -> RPKI cache_example/);
});

test("inactive static BFD text in comments or interface names does not emit a BFD protocol", () => {
  const config = renderBirdConfig(left, [], [], [], [], [], [], [{
    id: "s4", name: "static_test", nodeId: left.id, family: "ipv4",
    raw: "# bfd yes;\nroute 203.0.113.0/24 via \"bfd\";",
  }]);
  assert.doesNotMatch(config, /protocol bfd/);
});

test("a Static route marker never claims later routes, BGP errors or invalid line numbers", () => {
  const config = renderBirdConfig(left, [peer], [session], [], [], [], [], [{
    id: "routes", name: "local_routes", nodeId: "left", routes: [
      { prefix: "198.51.100.0/24", type: "blackhole", filter: { custom: "bgp_med = 50;" } },
      { prefix: "203.0.113.0/24", type: "blackhole" },
    ],
  }]);
  const line = (text) => {
    const index = config.split("\n").findIndex((entry) => entry.includes(text));
    assert.ok(index >= 0);
    return `bird.conf:${index + 1}:7 syntax error`;
  };
  assert.equal(locateStaticRouteDiagnostic(config, line("bgp_med"))?.section, "custom");
  assert.equal(locateStaticRouteDiagnostic(config, line("203.0.113.0/24")), null);
  assert.equal(locateStaticRouteDiagnostic(config, line("neighbor 192.0.2.3")), null);
  assert.equal(locateStaticRouteDiagnostic(config, "bird.conf:100000:4 syntax error"), null);
});

function mixedInventory(root) {
  const nodes = [
    { ...left, transport: "agent", deploymentMode: "include", mainConfigPath: path.join(root, "bird.conf"),
      generatedConfigPath: path.join(root, "managed.conf"), socketPath: path.join(root, "bird.ctl") },
    { ...right, transport: "local" },
  ];
  const importPolicy = { mode: "custom", filterId: "authorized" };
  return validateInventory({
    nodes,
    peers: [peer, { id: "core", nodeId: "left", name: "Core", address: "192.0.2.2", asn: 64512 }],
    sessions: [
      { ...session, bgp: { bfd: "on", connectionMode: "direct" },
        channels: { ipv4: { table: "business4", importPolicy, exportDefineId: "irr" }, ipv6: { table: "business6" } } },
      { ...session, id: "internal", peerId: "core", sessionType: "ibgp", protocolName: "core_bgp" },
    ],
    defines: [{ id: "irr", nodeIds: ["left"], label: "Allowed", name: "IRR4", type: "cidr4", entries: ["198.51.100.0/24"],
      entrySource: { kind: "irr-as-set", asSet: "AS-EXAMPLE", server: "irr.example", refreshIntervalSeconds: 900, prefixLimit: 100 } }],
    rpki: [
      { id: "file", nodeIds: ["left"], sourceType: "file", name: "local_cache", roa4Table: "LOCAL_ROA4", file4: path.join(root, "roa4.conf") },
      { id: "remote", nodeIds: ["left"], sourceType: "server", name: "remote_cache", remote: "192.0.2.8", roa6Table: "REMOTE_ROA6" },
    ],
    functions: [{ id: "valid", nodeIds: ["left"], name: "is_authorized",
      source: "function is_authorized() { return net ~ IRR4 && roa_check(LOCAL_ROA4, net, 64513) = ROA_VALID; }" }],
    filters: [{ id: "authorized", nodeIds: ["left"], name: "select_routes",
      source: "filter select_routes { if is_authorized() then accept; reject; }" }],
    directProtocols: [{ id: "direct_route", name: "internal_direct", nodeId: "left", interfaces: ["eth*"] }],
    kernelProtocols: [{ id: "sync", name: "kernel_sync", nodeIds: ["left"], table: 101,
      tables: { ipv4: table4, ipv6: table6 }, importPolicies: { ipv4: importPolicy } }],
    pipeProtocols: [{ ...pipe, exportPolicy: importPolicy }],
    staticProtocols: [{
      id: "origin", name: "local_origin", nodeId: "left", family: "ipv4", table: table4, defineId: "irr",
      action: { type: "via", nextHops: [{ address: "192.0.2.4", bfd: true }] },
    }],
    sourcePolicies: [{ id: "egress", label: "Egress", nodeIds: ["left"], internalDefineIds: ["irr"],
      groups: [{ egressAddress: "192.0.2.6", sources: ["203.0.113.0/24"], kernelTable: 200 }] }],
    ospfDomains: [{
      id: "ospf_lab", name: "Core area",
      nodeConfigs: nodes.map(({ id }) => ({ nodeId: id, versions: ["ospfv2", "ospfv3"], bfd: true })),
      links: [{ id: "backbone", fromNodeId: "left", toNodeId: "right", area: "0.0.0.0",
        localInterface: "eth0", remoteInterface: "eth1", cost: 20, hello: 10, dead: 40, authentication: "none" }],
    }],
  });
}

test("native BIRD parses complete include and legacy node bundles from one mixed-protocol inventory", {
  skip: nativeBirdSkipReason(), timeout: 15_000,
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-domain-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = mixedInventory(root);
  const [first, second] = state.nodes;
  const bundle = configBundleForNode(state, first);
  assert.deepEqual(bundle, configBundleForNode(validateInventory(JSON.parse(JSON.stringify(state))), first));
  assert.deepEqual(bundle, renderBirdConfigBundle(
    first, state.peers, state.sessions, state.functions, state.filters, state.defines, state.rpki, state.staticProtocols,
    state.sourcePolicies, state.ospfDomains, state.directProtocols, state.kernelProtocols, state.pipeProtocols,
  ));
  assert.equal(bundle.resources.length, 1);
  assert.equal((bundle.main.match(/protocol bfd birdbox_bfd/g) ?? []).length, 1);
  assert.equal((bundle.main.match(/ipv4 table business4;/g) ?? []).length, 1);
  for (const block of ["direct", "kernel", "pipe", "static", "rpki", "bgp", "ospf v2", "ospf v3"]) {
    assert.ok(bundle.main.includes(`protocol ${block} `), block);
  }
  assert.match(bundle.main, /protocol bgp core_bgp/);
  assert.match(bundle.main, /protocol bgp upstream_bgp/);
  assert.match(bundle.main, /protocol kernel bb_spe_k_/);
  await fs.mkdir(path.join(root, "resources"));
  for (const file of bundle.resources) await fs.writeFile(path.join(root, "resources", file.relativePath), file.content);
  await fs.writeFile(path.join(root, "roa4.conf"), "route 198.51.100.0/24 max 28 as 64513;\n");
  await fs.writeFile(first.generatedConfigPath, bundle.main);
  await fs.writeFile(first.mainConfigPath,
    `router id ${first.routerId};\nprotocol device host_device {}\ninclude "${first.generatedConfigPath}";\n`);
  await parseBirdConfig(first.mainConfigPath);

  const legacy = configBundleForNode(state, second);
  assert.deepEqual(legacy.resources, []);
  assert.match(legacy.main, /protocol device birdbox_device/);
  assert.doesNotMatch(legacy.main, /IRR4|LOCAL_ROA4|business4|select_routes|source-policy|include |protocol bgp/);
  const standalone = path.join(root, "legacy.conf");
  await fs.writeFile(standalone, legacy.main);
  await parseBirdConfig(standalone);
});
