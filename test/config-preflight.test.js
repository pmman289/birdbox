import assert from "node:assert/strict";
import test from "node:test";
import { validateInventory } from "../src/bird.js";
import { createConfigPreflight, enabledResourceProbe } from "../src/config-preflight.js";

function scenario(preflight) {
  const current = validateInventory({
    nodes: Array.from({ length: 23 }, (_, i) => ({
      id: `edge_${i}`, name: `Edge ${i}`, transport: "agent", routerId: `192.0.2.${i + 1}`,
    })),
  });
  const candidate = validateInventory({
    ...current, defines: [{
      name: "TEST_PREFIXES", id: "prefixes", nodeIds: null, label: "Example",
      type: "cidr4", enabled: true, entries: ["203.0.113.0/24"],
    }],
  });
  const store = { read: async () => current, revisionOf: () => 1 };
  const preview = createConfigPreflight({ store, deploymentService: { preflight } });
  return { candidate, ids: current.nodes.map(node => node.id), run: (ids, signal) => preview(current, candidate, ids, { signal }) };
}

test("large previews bound in-flight work, retain input order and let other previews progress", async () => {
  let inFlight = 0;
  let peak = 0;
  const gate = Promise.withResolvers();
  const started = [];
  const { run, ids, candidate } = scenario(async node => {
    const index = started.length;
    started.push(node.id);
    if (node.id !== "edge_22") {
      peak = Math.max(peak, ++inFlight);
      if (index < 7) await gate.promise;
      else await new Promise(resolve => setImmediate(resolve));
      inFlight--;
    }
    return { ok: true, stdout: "", stderr: "" };
  });
  assert.equal(enabledResourceProbe(candidate, "defines", "prefixes"), candidate);
  const group = run([...ids.slice(0, 22), "edge_1"]);
  assert.equal(started.length, 8);
  const independent = await run(["edge_22"]);
  assert.equal(independent[0].nodeId, "edge_22");
  gate.resolve();
  const results = await group;
  assert.deepEqual(results.map(item => item.nodeId), ids.slice(0, 22));
  assert.equal(peak, 8);
  assert.equal(started.length, ids.length);
  assert.ok(results.every(item => item.checked && item.validation.ok));
});

test("cancellation reaches all active node previews and prevents queued transfers", async () => {
  const controller = new AbortController();
  const started = [];
  const aborted = [];
  const { run, ids } = scenario((node, _bundle, signal) => new Promise((_, reject) => {
    started.push(node.id);
    signal.addEventListener("abort", () => { aborted.push(node.id); reject(signal.reason); }, { once: true });
  }));
  const preview = run(ids, controller.signal);
  controller.abort();
  await assert.rejects(preview, { name: "AbortError" });
  assert.deepEqual(started, ids.slice(0, 8));
  assert.deepEqual(aborted, started);
});
