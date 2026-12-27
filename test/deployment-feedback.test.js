import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../apps/web/src/shared/api-client.ts";
import { deploymentFailure, ruleObservations } from "../apps/web/src/shared/deployment-failure.ts";

function receipt(options = {}) {
  const deployment = {
    applied: false, nodeIds: ["a", "b", "c"],
    rollback: { attempted: true, succeeded: true, error: null },
    nodeResults: [
      { nodeId: "a", status: "rolled_back", write: "confirmed", configRollback: "confirmed", rulesRollback: "confirmed" },
      { nodeId: "b", status: "failed", code: "APPLY_NOT_STARTED", write: "not_started" },
      { nodeId: "c", status: "not_attempted", preflight: "passed" },
    ],
  };
  return new ApiError("private diagnostic", { data: { deployment }, requestId: "op-1", ...options });
}

test("deployment panel requires consistent per-node facts before offering a retry", () => {
  const known = deploymentFailure(receipt());
  assert.equal(known.restored, true);
  assert.equal(known.requestId, "op-1");
  assert.deepEqual(known.rows.map(row => row.status), ["已应用，已回滚", "节点拒绝，未写入", "仅预检通过，未执行"]);
  assert.ok(!JSON.stringify(known).includes("private diagnostic"));
  for (const mutate of [
    report => report.nodeResults.pop(),
    report => { report.nodeResults[0].configRollback = "unknown"; },
    report => { report.nodeResults[0].rulesRollback = "failed"; },
    report => { report.nodeResults[1].write = "confirmed"; },
    report => { report.nodeResults[1].status = "unknown"; },
    report => { report.nodeResults[2].nodeId = "a"; },
    report => { report.nodeResults[2].write = "attempted"; },
    report => { report.rollback.attempted = false; },
    report => { report.rollback.succeeded = false; },
  ]) {
    const error = receipt();
    mutate(error.data.deployment);
    assert.equal(deploymentFailure(error).restored, false, String(mutate));
  }
  const lost = deploymentFailure(receipt({ unknownOutcome: true }));
  assert.equal(lost.restored, false);
  assert.ok(lost.rows.every(row => row.status.includes("未知")));
  assert.equal(lost.rows[0].rules, "待核实");
  assert.equal(deploymentFailure(receipt({ code: "DEPLOYMENT_CLEANUP_PENDING" })), null);
});

test("rule readback compares the actual sets and rejects missing or ambiguous evidence", () => {
  function node() {
    return { nodeId: "a", lastCheckedAt: "2026-12-27T08:00:00.000Z", rules: {
      expected: 4, installed: 4, missing: ["rule-1"], unexpected: ["rule-2"], error: null, persistence: "ready",
    } };
  }
  const data = { resourceId: "mapping", nodes: [node()] };
  assert.match(ruleObservations("mapping", data).get("a"), /规则有差异 4 \/ 4/);
  data.nodes[0].rules.error = "read failed";
  assert.equal(ruleObservations("mapping", data).get("a"), "规则状态无法核实");
  data.nodes.push(node());
  assert.throws(() => ruleObservations("mapping", data), /范围/);
  assert.throws(() => ruleObservations("other", data), /不匹配/);
});
