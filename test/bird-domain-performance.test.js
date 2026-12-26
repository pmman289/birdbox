import assert from "node:assert/strict";
import { availableParallelism, cpus, release } from "node:os";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { validateInventory } from "../src/bird-inventory.js";
import { validateResourceDependencyGraph } from "../src/bird-resource-dependencies.js";
import { parseRouteDetails } from "../src/bird-runtime-parser.js";

function dependencyChain(count) {
  const functions = Array.from({ length: count }, (_, index) => {
    const name = `fn_${index}`;
    const expression = index === 0 ? "true" : `fn_${index - 1}()`;
    return { id: name, name, source: `function ${name}() { return ${expression}; }`, nodeIds: null, enabled: true };
  });
  return {
    defines: [], rpki: [], functions,
    filters: [{ id: "accept_all", name: "accept_all", nodeIds: null, enabled: true,
      source: `filter accept_all { if fn_${count - 1}() then accept; reject; }` }],
  };
}

function sourcePolicies(count) {
  return {
    nodes: [{ id: "one", name: "One", transport: "local", routerId: "192.0.2.1" }],
    sourcePolicies: Array.from({ length: count }, (_, i) => ({
      id: `egress_${i}`, label: `Egress ${i}`, rulePriorityBase: 10000 + 1024 * i,
      groups: Array.from({ length: 16 }, (_, j) => ({
        kernelTable: 300 + i * 16 + j, egressAddress: `192.0.2.${j + 1}`,
        sources: Array.from({ length: 64 }, (_, k) => `10.${i}.${j}.${k}/32`),
      })),
    })),
  };
}

// A legacy inventory at the per-Static override limit, including the empty
// per-route blocks persisted by earlier versions. No IRR or database access.
function staticInventory(count) {
  const defines = Array.from({ length: count }, (_, index) => ({
    id: `routes_${index}`, name: `ROUTES_${index}`, type: "cidr4",
    entries: Array.from({ length: 256 }, (_, item) => `10.1.${index}.${item}/32`),
  }));
  return {
    nodes: [{ id: "one", name: "One", transport: "local", routerId: "192.0.2.1" }],
    defines,
    staticProtocols: defines.map(({ id, entries }, index) => ({
      id: `static_${index}`, name: `static_${index}`, nodeId: "one", defineId: id, action: "blackhole",
      routeActions: Object.fromEntries(entries.map((prefix, i) => [prefix, i === 0 ? "unreachable" : "blackhole"])),
      routeFilters: Object.fromEntries(entries.map((prefix) => [prefix, { operations: [], custom: "" }])),
    })),
  };
}

function measure(t, label, check) {
  check();
  if (process.env.BIRDBOX_DOMAIN_BENCH !== "1") return;
  const samples = [];
  for (let index = 0; index < 5; index++) {
    const start = performance.now();
    check();
    samples.push(performance.now() - start);
  }
  const median = [...samples].sort((a, b) => a - b)[2];
  t.diagnostic(`${label} median of 5 = ${median.toFixed(3)} ms, samples (ms) = ${samples.map(n => n.toFixed(3)).join(", ")}`);
}

// Timings are diagnostics, never machine-dependent assertions.
test("BIRD domain performance with a long chain and a populated source policy inventory", (t) => {
  if (process.env.BIRDBOX_DOMAIN_BENCH === "1") {
    t.diagnostic(`Node ${process.version}, V8 ${process.versions.v8}, ${process.platform} ${release()} ${process.arch}, ${cpus()[0]?.model}, available CPUs = ${availableParallelism()}`);
  }
  const chain = dependencyChain(300);
  const inventory = sourcePolicies(8);
  measure(t, "300 functions", () => validateResourceDependencyGraph(chain));
  measure(t, "8192 source CIDRs", () => assert.equal(validateInventory(inventory).sourcePolicies.length, 8));
  const legacy = staticInventory(32);
  measure(t, "32 Static resources with 256 prefixes each", () => {
    const { staticProtocols } = validateInventory(legacy);
    assert.equal(staticProtocols.length, 32);
    for (const [index, resource] of staticProtocols.entries()) {
      assert.equal(resource.routeActions[`10.1.${index}.0/32`], "unreachable");
      assert.equal(resource.routeActions[`10.1.${index}.255/32`] ?? resource.action, "blackhole");
    }
  });
});

test("BIRD resolves deep dependencies without exhausting the JavaScript call stack", () => {
  const chain = dependencyChain(12000);
  assert.doesNotThrow(() => validateResourceDependencyGraph(chain));
  chain.functions[0].source = "function fn_0() { return fn_11999(); }";
  assert.throws(() => validateResourceDependencyGraph(chain), /资源依赖形成循环：Function fn_0 -> Function fn_11999/);
});

test("BIRD runtime pagination preserves the first, middle, last and empty windows of a 50k-route response", (t) => {
  const size = 50_000;
  const limit = 100;
  const prefix = i => `198.18.${i >>> 8}.${i & 255}/32`;
  const route = i => `${prefix(i)} unicast [bgp1 10:00:00] * (100)\n  via 192.0.2.1 on eth0\n  BGP.med: ${i}`;
  const raw = "Table master4:\n" + Array.from({ length: size }, (_, i) => route(i)).join("\n") + "\n";
  if (process.env.BIRDBOX_DOMAIN_BENCH === "1") t.diagnostic(`Full response size = ${Buffer.byteLength(raw)} bytes`);
  for (const offset of [0, 1_000, 24_950, 49_911, 50_000]) {
    const expected = Array.from({ length: Math.min(limit, size - offset) }, (_, i) => ({
      prefix: prefix(offset + i), summary: "unicast [bgp1 10:00:00] * (100)",
      details: `via 192.0.2.1 on eth0\n  BGP.med: ${offset + i}`,
    }));
    measure(t, `route window offset ${offset}`, () => {
      const page = parseRouteDetails(raw, "ipv4", limit, offset);
      assert.equal(page.table, "master4");
      assert.equal(page.truncated, offset + limit < size);
      assert.deepEqual(page.routes, expected);
    });
  }
});
