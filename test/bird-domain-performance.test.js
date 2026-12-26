import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { validateInventory } from "../src/bird-inventory.js";
import { validateResourceDependencyGraph } from "../src/bird-resource-dependencies.js";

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

function measure(t, label, check) {
  check();
  if (process.env.BIRDBOX_DOMAIN_BENCH !== "1") return;
  const samples = [];
  for (let index = 0; index < 5; index++) {
    const start = performance.now();
    check();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(`${label} median of 5 = ${samples[2].toFixed(2)} ms`);
}

// Timings are diagnostics, never machine-dependent assertions.
test("BIRD domain performance with a long chain and a populated source policy inventory", (t) => {
  const chain = dependencyChain(300);
  const inventory = sourcePolicies(8);
  measure(t, "300 functions", () => validateResourceDependencyGraph(chain));
  measure(t, "8192 source CIDRs", () => assert.equal(validateInventory(inventory).sourcePolicies.length, 8));
});

test("BIRD resolves deep dependencies without exhausting the JavaScript call stack", () => {
  const chain = dependencyChain(12000);
  assert.doesNotThrow(() => validateResourceDependencyGraph(chain));
  chain.functions[0].source = "function fn_0() { return fn_11999(); }";
  assert.throws(() => validateResourceDependencyGraph(chain), /资源依赖形成循环：Function fn_0 -> Function fn_11999/);
});
