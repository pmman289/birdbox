import test from "node:test";
import assert from "node:assert/strict";

import { summarizeRuntime, areaCount } from "../apps/web/src/ospf/runtime-summary.js";

const v2 = { state: "Full/PtP", neighbors: 2, routes: 3 };
const v3 = { state: "Full/PtP", neighbors: 2, routes: 4 };

test("OSPF combines both versions per interface while preserving parallel adjacencies", () => {
  const neighbors = [
    { version: "ospfv2", routerId: "192.0.2.1", interface: "bb0" },
    { version: "ospfv3", routerId: "192.0.2.1", interface: "bb0" },
    { version: "ospfv2", routerId: "192.0.2.1", interface: "bb1" },
    { version: "ospfv3", routerId: "192.0.2.2", interface: "bb0" },
  ];
  const summary = summarizeRuntime({ v2, v3, neighbors });
  assert.equal(summary.neighbors, 3);
  assert.equal(summary.routes, 7);
  assert.deepEqual(summary.neighborDetails, neighbors);
  assert.equal(areaCount(summary), "未知");
});

test("OSPF reads legacy counters, preserves partial errors and distinguishes unknown from zero areas", () => {
  const legacy = summarizeRuntime({ v2, v3: { state: null, error: "offline", neighbors: 0, routes: null } });
  assert.equal(legacy.neighbors, 2);
  assert.equal(legacy.routes, 3);
  assert.equal(legacy.error, "offline");
  assert.deepEqual(legacy.neighborDetails, []);
  assert.deepEqual(legacy.routeDetails, []);
  const protocol = { state: "up", areasAvailable: true, areas: [] };
  const result = summarizeRuntime({ v2: { ...v2, protocol }, v3: { ...v3, protocol: { state: "not_configured" } } });
  assert.equal(areaCount(result), 0);
  protocol.areas.push({ area: "0.0.0.0" });
  result.protocols.v3 = { ...protocol, areas: [{ area: "0.0.0.0" }, { area: "0.0.0.1" }] };
  assert.equal(areaCount(result), 2);
  result.protocols.v3.areasAvailable = false;
  assert.equal(areaCount(result), "未知");
});
