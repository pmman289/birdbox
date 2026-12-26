import assert from "node:assert/strict";
import test from "node:test";
import { validateInventory } from "../src/bird.js";
import { createConfigPreflight, enabledResourceProbe, passedPreflight } from "../src/config-preflight.js";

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

test("a fatal inventory error drains active checks and never starts the queued nodes", async () => {
  const started = [];
  const released = [];
  const { run, ids } = scenario(async (node, _bundle, signal) => {
    started.push(node.id);
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    await new Promise(resolve => setImmediate(resolve));
    released.push(node.id);
    signal.throwIfAborted();
  });
  await assert.rejects(run([ids[0], "missing", ...ids.slice(1)]), { status: 404 });
  assert.deepEqual(started, ids.slice(0, 7));
  assert.deepEqual(released, started);
});

test("per-node failures retain usable diagnostics without reflecting credentials or internal exceptions", async () => {
  const { run, ids } = scenario(async node => {
    if (node.id === "edge_0") throw new Error("internal implementation detail");
    if (node.id === "edge_1") throw Object.assign(new Error("SSH unset token=fixture-value"), { status: 409, code: "TASK_BUSY" });
    if (node.id === "edge_2") return { ok: false, stdout: 'password "fixture-value"', stderr: "line 5 /api/nodes/setup-script/fixture-value" };
    return { ok: true, stdout: "", stderr: "" };
  });
  const results = (await run(ids.slice(0, 4))).map(item => item.validation);
  assert.deepEqual(results.map(item => item.ok), [false, false, false, true]);
  assert.equal(results[0].code, "NODE_PREFLIGHT_ERROR");
  assert.equal(results[1].code, "TASK_BUSY");
  assert.match(results[1].stderr, /SSH unset/);
  assert.match(results[2].stderr, /line 5/);
  assert.doesNotMatch(JSON.stringify(results), /fixture-value|implementation detail/);
});

test("malformed node responses fail closed and extra fields never enter the public validation", async () => {
  const { run, ids } = scenario(async node => {
    if (node.id === "edge_0") return { ok: "yes", stdout: "", stderr: "" };
    if (node.id === "edge_1") return null;
    if (node.id === "edge_2") return { ok: true, stdout: { detail: "private-result" } };
    return { ok: true, stdout: "", stderr: "", privateDebug: "private-result", rollbackPrepared: true };
  });
  const checks = await run(ids.slice(0, 4));
  assert.deepEqual(checks.map(({ validation }) => validation.ok), [false, false, false, true]);
  assert.ok(checks.slice(0, 3).every(({ validation }) => validation.code === "NODE_PREFLIGHT_INVALID"));
  assert.deepEqual(checks[3].validation, { ok: true, stdout: "", stderr: "", rollbackPrepared: true });
  assert.doesNotMatch(JSON.stringify(checks), /private-result/);
});

test("node coverage rejects missing, duplicate, failed and unexpected results", () => {
  const scope = ["one", "two", "one"];
  const check = (nodeId, ok = true) => ({ nodeId, validation: { ok } });
  assert.ok(passedPreflight(scope, [check("one"), check("two")]));
  for (const results of [
    [], [check("one")], [check("one"), check("one")], [check("one"), check("three")],
    [check("one"), check("two", false)], [check("one"), check("two"), check("three")],
  ]) assert.equal(passedPreflight(scope, results), false);
});
