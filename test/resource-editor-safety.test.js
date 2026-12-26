import test from "node:test";
import assert from "node:assert/strict";
import { ref } from "vue";
import { indexTables, commonTables } from "../apps/web/src/resources/table-catalog.ts";
import { planSummary, verifiedPlans } from "../apps/web/src/resources/source-policy-plans.ts";
import { assertEditorContext, assertReviewedResource, useEditorRecovery } from "../apps/web/src/resources/editor-recovery.ts";
import { ApiError } from "../apps/web/src/shared/api-client.ts";

test("table intersections keep insertion order, deduplicate nodes and separate address families", () => {
  const table = (nodeId, name, family = "ipv4") => ({ nodeId, name, family });
  const rows = [
    table("a", "local"), table("a", "blue"), table("b", "blue"), table("a", "blue"),
    table("a", "red"), table("b", "red"), table("a", "blue", "ipv6"), table("b", "local", "ipv6"),
  ];
  const index = indexTables(rows);
  assert.deepEqual(commonTables(index, ["a", "b", "b"]), { ipv4: ["blue", "red"], ipv6: [] });
  assert.deepEqual(commonTables(index, ["a"]), { ipv4: ["local", "blue", "red"], ipv6: ["blue"] });
  assert.deepEqual(commonTables(index, []), { ipv4: [], ipv6: [] });
  assert.deepEqual(commonTables(index, ["a", "missing"]), { ipv4: [], ipv6: [] });
});

test("large table intersections use at most one membership check per distinct table row", () => {
  const targets = Array.from({ length: 256 }, (_, i) => "node" + i);
  const rows = targets.flatMap(nodeId => [
    ...Array.from({ length: 100 }, (_, i) => ({ nodeId, name: "common" + i, family: "ipv4" })),
    { nodeId, name: "only_" + nodeId, family: "ipv4" },
  ]);
  const index = indexTables(rows);
  let checks = 0;
  for (const set of index.ipv4.values()) {
    const has = set.has.bind(set);
    set.has = id => { checks++; return has(id); };
  }
  assert.equal(commonTables(index, targets).ipv4.length, 100);
  assert.ok(checks <= rows.length);
});

test("draft summaries discard executable content and receipts must identify one operation and resource", () => {
  const plan = {
    resourceId: "new", nodeId: "a", operation: "create", management: "local", managedRules: [{}],
    applyScript: "command", cleanupScript: "command", systemdUnit: "command",
    systemdInstallScript: "command", instructions: ["command"], birdConfig: "fragment",
  };
  const summary = planSummary(plan);
  assert.equal(summary.rules, 1);
  assert.equal(summary.birdConfig, "fragment");
  assert.doesNotMatch(JSON.stringify(summary), /command/);
  const targets = new Map([["a", "local"]]);
  assert.equal(verifiedPlans([plan], "new", "create", targets).get("a"), plan);
  assert.equal(verifiedPlans([plan], "old", "create", targets), null);
  assert.equal(verifiedPlans([plan], "new", "delete", targets), null);
  assert.equal(verifiedPlans([plan], "new", "reconcile", targets), null);
  assert.equal(verifiedPlans([plan, plan], "new", "create", targets), null);
});

test("the selected scope and the union of affected nodes are independent checks", () => {
  const scopeNodes = ["a", "b"].map(id => ({ id, name: id, transport: "agent" }));
  const configs = scopeNodes.map(({ id: nodeId }) => ({ nodeId, config: "", diff: "removed", validation: { ok: true } }));
  const check = (resource, desired, checks = configs) => assertReviewedResource({
    inventoryRevision: 7, resource: { ...resource, id: "r" }, configs: checks,
    valid: true, previewId: "review", candidateHash: "hash",
  }, "r", 7, ["a", "b"], desired);
  assert.doesNotThrow(() => check({ nodeIds: ["b"] }, ["b"]));
  assert.doesNotThrow(() => check({ nodeIds: ["b", "a"] }, ["a", "b"]));
  assert.doesNotThrow(() => check({ nodeIds: null }, null));
  assert.doesNotThrow(() => check({ nodeId: "b" }, "b"));
  assert.throws(() => check({ nodeIds: ["a"] }, ["b"]));
  assert.throws(() => check({ nodeId: "a" }, "b"));
  assert.throws(() => check({ nodeIds: ["b"] }, ["b"], configs.slice(1)));
  assert.throws(() => check({ nodeIds: ["a", "b"] }, null));
  assert.throws(() => check({ nodeIds: null }, ["a", "b"]));
  const context = scope => assertEditorContext({ inventoryRevision: 7, resource: { ...scope, id: "r" }, scopeNodes }, "r", 7);
  for (const scope of [{}, { nodeIds: [] }, { nodeIds: ["b", "b"] }, { nodeId: "retired" }, { nodeIds: ["a", "unknown"] }]) {
    assert.throws(() => context(scope));
  }
  for (const scope of [{ nodeIds: ["a"] }, { nodeIds: ["a", "b"] }, { nodeId: "b" }, { nodeIds: null }]) {
    assert.doesNotThrow(() => context(scope));
  }
});

test("only indeterminate, committed and conflicting writes block subsequent submissions", () => {
  const editor = useEditorRecovery(() => "directs", ref(null));
  editor.record(new ApiError("rolled back", { code: "DEPLOYMENT_FAILED" }), "reserved");
  assert.equal(editor.conflict.value, false);
  for (const options of [{ unknownOutcome: true }, { code: "DEPLOYMENT_CLEANUP_PENDING" }, { code: "STATE_CONFLICT" }]) {
    editor.record(new ApiError("failed", options), "reserved");
    assert.equal(editor.conflict.value, true);
    if (options.code !== "STATE_CONFLICT") assert.match(editor.status.value, /reserved/);
    editor.compare({ inventoryRevision: 2, resource: null });
    assert.equal(editor.conflict.value, true);
    assert.equal(editor.comparison.value.resource, null);
    editor.clear();
    assert.equal(editor.conflict.value, false);
  }
});
