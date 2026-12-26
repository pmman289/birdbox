import assert from "node:assert/strict";
import test from "node:test";
import { setupResourceApi } from "./helpers/resource-api.js";
import { RULE_TRANSACTION_METHOD } from "../src/agent-protocol.js";
import { configureAgentBroker } from "../src/node-executor.js";
import { readDeploymentJournal } from "../src/deployment-journal.js";

const policy = () => ({
  id: "mapping", label: "One", nodeIds: ["one"], rulePriorityBase: 10000,
  groups: [{ egressAddress: "192.0.2.100", sources: ["198.18.10.0/24"], kernelTable: 200 }],
  copyInternalRoutes: false, internalDefineIds: [], enabled: true,
});
const stage = ({ deploymentId }) => ({ ok: true, result: { rollbackPrepared: deploymentId } });
const apply = h => h.deploymentService.mutateAndApply(draft => draft.sourcePolicies.push(policy()), ["one"]);
const conflict = code => ({ ok: false, code, stderr: "priority 10000 conflicts with an unmanaged rule; no rules changed" });

for (const retry of [false, true]) {
  test(`a confirmed rule conflict skips only rule compensation and releases the deployment journal (retry: ${retry})`, async t => {
    const h = await setupResourceApi(t);
    h.failures.set("one:bird.stage", stage);
    h.failures.set("one:network.ip_rules", conflict("IP_RULES_NOT_STARTED"));
    if (retry) h.failures.set("one:bird.rollback", "unreachable");
    await assert.rejects(apply(h), { code: "IP_RULES_NOT_STARTED", status: 502 });
    assert.deepEqual(h.calls.map(c => c.method), ["bird.stage", "bird.apply", "network.ip_rules", "bird.rollback"]);
    if (retry) {
      const journal = await h.deploymentService.readJournal();
      assert.deepEqual(journal.active.rulesNotStartedNodeIds, ["one"]);
      assert.throws(() => readDeploymentJournal({ version: 1, active: { ...journal.active, rulesNotStartedNodeIds: ["two"] } }), /无效/);
      h.failures.delete("one:bird.rollback");
      h.calls.length = 0;
      await h.deploymentService.recover();
      assert.deepEqual(h.calls.map(c => c.method), ["bird.rollback"]);
    }
    assert.equal((await h.deploymentService.readJournal()).active, null);
    await h.deploymentService.mutateAndApply(draft => { draft.nodes[1].name = "Updated"; }, ["two"]);
    const current = await h.store.read();
    assert.equal(current.nodes[1].name, "Updated");
    assert.deepEqual(current.sourcePolicies, []);
  });
}

test("legacy failure text alone cannot suppress rollback of an uncertain rule deployment", async t => {
  const h = await setupResourceApi(t);
  h.failures.set("one:bird.stage", stage);
  h.failures.set("one:network.ip_rules", conflict("IP_RULES_FAILED"));
  await assert.rejects(apply(h), { code: "IP_RULES_FAILED" });
  assert.equal(h.calls.filter(c => c.method === "network.ip_rules").length, 2);
  const journal = await h.deploymentService.readJournal();
  assert.equal(journal.active.rulesNotStartedNodeIds, undefined);
  assert.equal(journal.active.direction, "rollback");
  h.failures.clear();
  await h.deploymentService.recover();
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

function useTransactions(h, respond) {
  configureAgentBroker({
    status: () => ({ connected: true, capabilities: [RULE_TRANSACTION_METHOD] }),
    async dispatch(nodeId, method, params) {
      h.calls.push({ nodeId, method, params });
      if (method === "bird.stage") return stage(params);
      return respond?.(method, params) ?? { ok: true };
    },
  });
}

test("a failed inventory commit restores the first adoption by ID, with the same forward data after restart", async t => {
  const h = await setupResourceApi(t);
  let unavailable = true;
  useTransactions(h, (method, params) => method === RULE_TRANSACTION_METHOD && params.direction === "rollback" && unavailable
    ? { ok: false, code: "AGENT_OFFLINE", stderr: "unreachable" } : undefined);
  const replace = t.mock.method(h.store, "replace", async () => { throw new Error("commit failed"); });
  await assert.rejects(apply(h), /commit failed/);
  replace.mock.restore();
  const journal = await h.deploymentService.readJournal();
  assert.deepEqual(journal.active.ruleTransactionNodeIds, ["one"]);
  unavailable = false;
  await h.deploymentService.recover();
  const requests = h.calls.filter(c => c.method === RULE_TRANSACTION_METHOD).map(c => c.params);
  assert.deepEqual(requests.map(r => r.direction), ["forward", "rollback", "rollback"]);
  assert.deepEqual(requests[1], { ...requests[0], direction: "rollback" });
  assert.deepEqual(requests[2], requests[1]);
  assert.equal(requests[0].deploymentId, journal.active.id);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("a historical rule count above the RPC limit requires the Agent's durable snapshot, never a truncated request", async t => {
  const h = await setupResourceApi(t);
  const policies = Array.from({ length: 4 }, (_, index) => ({
    ...policy(), id: "p" + index, label: "Policy " + index, rulePriorityBase: 10000 + index * 1024,
    groups: Array.from({ length: 16 }, (_, slot) => ({
      id: "gw_" + slot, egressAddress: "172.20.0." + (slot + 1), kernelTable: 400 + index * 16 + slot, ruleSlot: slot,
      sources: Array.from({ length: slot ? 64 : index ? 60 : 61 }, (_, i) => `10.${index}.${slot}.${i}/32`),
    })),
  }));
  await h.store.mutate(draft => { draft.sourcePolicies = policies; });
  const reduce = () => h.deploymentService.mutateAndApply(draft => draft.sourcePolicies[0].groups[0].sources.pop(), ["one"]);
  await assert.rejects(reduce(), { code: "AGENT_UPGRADE_REQUIRED" });
  assert.deepEqual(h.calls, []);
  useTransactions(h);
  await reduce();
  const submitted = h.calls.find(c => c.method === RULE_TRANSACTION_METHOD).params;
  assert.equal(submitted.useSavedRules, true);
  assert.deepEqual(submitted.removeRules, []);
  assert.equal(submitted.rules.length, 4096);
  h.calls.length = 0;
  await assert.rejects(h.deploymentService.mutateAndApply(draft => draft.sourcePolicies[0].groups[0].sources.push("10.0.0.60/32"), ["one"]),
    { code: "IP_RULE_LIMIT" });
  assert.deepEqual(h.calls, []);
});
