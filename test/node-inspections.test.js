import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { validateInventory } from "../src/bird.js";
import { DashboardService } from "../src/dashboard-service.js";
import { NodeInspections } from "../src/node-inspections.js";
import { mapRuntimeNodes, timedRead } from "../src/runtime-query.js";

function inventory(size) {
  return validateInventory({ nodes: Array.from({ length: size }, (_, i) => ({
    id: "node_" + i, name: "Router " + i, routerId: "192.0.2." + (i + 1), transport: "agent",
  })) });
}

function online(node) {
  return { nodeId: node.id, reachable: true, bird2: true, protocols: [], version: "2.17.5" };
}

test("the selected node loads independently and full dashboard clients keep their original contract", async () => {
  const state = inventory(64);
  const calls = [];
  let active = 0, peak = 0;
  const service = new DashboardService({
    getEvents: () => [], revisionOf: () => 7,
    inspections: new NodeInspections(async node => {
      calls.push(node.id);
      peak = Math.max(peak, ++active);
      await setImmediate();
      active--;
      if (node.id === "node_17") throw new Error("offline");
      return online(node);
    }),
  });
  const selected = await service.load(state, "node_63", null, { selectedOnly: true });
  assert.equal(selected.healthScope, "selected");
  assert.equal(selected.health.totalNodes, 1);
  assert.deepEqual(calls, ["node_63"]);
  const rest = await service.health(state, "node_63");
  assert.equal(rest.inventoryRevision, 7);
  assert.equal(rest.nodeStatuses.length, 63);
  assert.deepEqual(rest.nodeStatuses.map(item => item.nodeId), state.nodes.slice(0, 63).map(node => node.id));
  assert.equal(rest.nodeStatuses[17].error, "offline");
  assert.equal(calls.length, 64);
  assert.equal(peak, 12);
  calls.length = 0;
  const compatible = await service.load(state, "node_63", null);
  assert.equal(calls[0], "node_63");
  assert.equal(calls.length, 64);
  assert.equal(compatible.healthScope, undefined);
  assert.equal(compatible.health.totalNodes, 64);
  assert.equal(compatible.health.onlineNodes, 63);
  assert.deepEqual(compatible.health.nodeStatuses.map(item => item.nodeId), state.nodes.map(node => node.id));
  assert.equal(compatible.config, selected.config);
});

test("a shared read is cancelled only after its last browser leaves, and a new revision never joins it", async () => {
  const node = inventory(1).nodes[0];
  const work = [];
  const inspections = new NodeInspections((_node, _timeout, signal) => {
    const { promise, resolve } = Promise.withResolvers();
    work.push({ signal, resolve });
    return promise;
  });
  const first = new AbortController(), last = new AbortController();
  const requests = [
    inspections.read(node, 1, first.signal), inspections.read(node, 1, last.signal), inspections.read(node, 2),
  ];
  assert.equal(work.length, 2);
  first.abort();
  assert.equal((await requests[0]).reachable, false);
  assert.equal(work[0].signal.aborted, false);
  last.abort();
  await requests[1];
  assert.equal(work[0].signal.aborted, true);
  assert.equal(work[1].signal.aborted, false);
  const restarted = inspections.read(node, 1);
  assert.equal(work.length, 3);
  for (const item of work) item.resolve(online(node));
  assert.deepEqual(await requests[2], online(node));
  assert.deepEqual(await restarted, online(node));
});

test("a batch deadline cancels work in progress without dispatching waiting nodes", async () => {
  const never = new Promise(() => {});
  let dispatched = 0;
  const result = await mapRuntimeNodes(Array.from({ length: 100 }, (_, i) => i), undefined,
    async (index, signal) => {
      try {
        return await timedRead(5000, () => { dispatched++; return never; }, "slow", signal);
      } catch (error) { return { index, error: error.message }; }
    }, 20);
  assert.equal(dispatched, 12);
  assert.equal(result.length, 100);
  assert.deepEqual(result.map(item => item.index), Array.from({ length: 100 }, (_, i) => i));
  assert.ok(result.every(item => item.error.includes("本轮检查超时")));
});

test("a request disconnected before the batch starts does not inspect a node", async () => {
  await assert.rejects(mapRuntimeNodes([1, 2], AbortSignal.abort(), async () => assert.fail("sent")),
    { name: "AbortError" });
});
