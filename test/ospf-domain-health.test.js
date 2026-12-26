import test from "node:test";
import assert from "node:assert/strict";
import { parseOspfSectionByTable, parseOspfNeighborDetails } from "../src/bird-runtime-ospf.js";
import { ospfNeighborState } from "../packages/contracts/src/ospf-neighbor.js";
import { inspectVersion, nodeHealth, summarizeRuntime } from "../apps/web/src/ospf/runtime-summary.ts";
import { activeTopology, absentMembers, removeAbsentMembers } from "../apps/web/src/ospf/domain-topology.ts";

const router = { id: "a", name: "A" };
const member = { nodeId: "a", enabled: true, versions: ["ospfv2"] };
const v2 = { state: "Full/PtP", configured: true, neighbors: 1, routes: 3, protocol: { state: "up" } };
const v3 = { ...v2, protocol: { state: "down" }, routes: null };
const neighbor = { routerId: "192.0.2.1", interface: "eth0", version: "ospfv2", state: "Full/PtP" };

test("the OSPF parser counts all neighbors and exposes an incomplete second adjacency regardless of ordering", () => {
  const lines = ["192.0.2.2 1 Full/PtP 10 eth1 192.0.2.2", "192.0.2.3 1 Init 11 eth2 192.0.2.3"];
  for (const rows of [lines, lines.slice().reverse()]) {
    const text = ["other:", "192.0.2.4 1 Down 12 eth3 192.0.2.4", "main:", "Router ID   Pri State   DTime Interface Router IP", ...rows, "last:"].join("\n");
    assert.deepEqual(parseOspfSectionByTable(text, "main"), { state: "Init", neighbors: 2 });
    const details = parseOspfNeighborDetails(text, "main", "ospfv2");
    const health = nodeHealth(router, member, summarizeRuntime({ v2, v3, neighbors: details }, member.versions));
    assert.equal(health.tone, "warn");
    assert.match(health.reason, /OSPFv2.*192\.0\.2\.3.*eth2.*Init/);
    assert.equal(health.counts.neighbors, 2);
    assert.equal(health.counts.routes, 3);
  }
});

test("a valid bidirectional DROther is distinct from an incomplete PtP or DR adjacency", () => {
  for (const state of ["2-Way/DROther", "2Way/Other", "2-way", "TwoWay/DROther"]) {
    assert.equal(ospfNeighborState(state), "two-way");
    assert.equal(inspectVersion(v2, [neighbor, { ...neighbor, state }]).tone, "up");
  }
  for (const state of ["2-Way/PtP", "2-Way/DR", "ExStart", "Exchange", "Loading", "Down"]) {
    assert.equal(inspectVersion(v2, [neighbor, { ...neighbor, state }]).tone, "warn");
  }
});

test("a zero-neighbor protocol, disabled member, missing data and an absent protocol remain separate", () => {
  const none = { configured: true, neighbors: 0, routes: 0, state: null };
  assert.equal(inspectVersion(none, []).label, "零邻居");
  assert.equal(inspectVersion({ ...none, configured: false }, []).label, "未配置");
  assert.equal(inspectVersion({ ...v2, protocol: { state: "not_configured" } }, [neighbor]).label, "未配置");
  assert.equal(nodeHealth(router, undefined).label, "尚未应用");
  assert.equal(nodeHealth(router, member).label, "未采集");
  assert.equal(nodeHealth(router, { ...member, enabled: false }, undefined, "timeout").label, "已停用");
  assert.equal(nodeHealth(router, member, undefined, "timeout").reason, "timeout");
});

test("only applied versions affect summaries, and both protocol and route errors are visible", () => {
  const runtime = {
    v2, v3: { ...v3, error: "route timeout", protocol: { state: "error", error: "protocol error" } },
    neighbors: [neighbor, { ...neighbor, interface: "eth1", version: "ospfv3" }],
    routes: [{ version: "ospfv2" }, { version: "ospfv3" }],
  };
  const v2Only = summarizeRuntime(runtime, member.versions);
  assert.equal(nodeHealth(router, member, v2Only).tone, "up");
  assert.equal(v2Only.error, null);
  assert.equal(v2Only.neighborDetails.length, 1);
  assert.equal(v2Only.routeDetails.length, 1);
  const combined = nodeHealth(router, { ...member, versions: ["ospfv2", "ospfv3"] }, summarizeRuntime(runtime));
  assert.match(combined.reason, /OSPFv3.*route timeout.*protocol error/);
  assert.equal(combined.counts.routes, 3);
  const down = nodeHealth(router, member, summarizeRuntime({ v2, v3 }));
  assert.match(down.reason, /OSPFv3.*未运行/);
});

test("path inspection stays on the applied link and removing a missing member keeps unrelated edits", () => {
  const b = { ...member, nodeId: "b" };
  const c = { ...member, nodeId: "c", enabled: false };
  const link = { id: "ab", fromNodeId: "a", toNodeId: "b", localInterface: "eth0", remoteInterface: "eth0" };
  const domain = { nodeConfigs: [member, b, c], links: [link, { ...link, id: "ac", toNodeId: "c" }] };
  const live = activeTopology(domain, [router, { id: "b" }, { id: "c" }]);
  assert.deepEqual(live.nodes.map(node => node.id), ["a", "b"]);
  assert.deepEqual(live.links.map(item => item.to), ["b"]);
  assert.deepEqual(activeTopology(undefined, [router]).links, []);
  const configs = { a: { ...member, routerId: "192.0.2.88" }, b, c };
  const links = [...live.links, { ...live.links[0], id: "ac", to: "c" }];
  const missing = absentMembers(configs, links, new Set(["a", "c"]));
  assert.deepEqual([...missing.ids], ["b"]);
  assert.deepEqual(missing.links.map(item => item.id), ["ab"]);
  const next = removeAbsentMembers(configs, links, missing.ids);
  assert.deepEqual(Object.keys(next.members), ["a", "c"]);
  assert.equal(next.members.a.routerId, "192.0.2.88");
  assert.deepEqual(next.links.map(item => item.id), ["ac"]);
  assert.equal(configs.b, b);
  assert.deepEqual(live.links.map(item => item.to), ["b"]);
});
