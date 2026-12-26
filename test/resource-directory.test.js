import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, shallowRef } from "vue";
import { useResourceDirectory } from "../apps/web/src/resources/use-resource-directory.ts";

function directory(t) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const snapshot = shallowRef({
    inventory: {
      nodes: [
        { id: "router", transport: "ssh" },
        ...Array.from({ length: 21 }, (_, i) => ({ id: "agent" + i, transport: "agent" })),
      ],
      defines: [{ id: "net", nodeIds: null, name: "net", type: "cidr4", entries: ["192.0.2.0/24"] }],
    },
    health: { nodeStatuses: [] },
  });
  return { snapshot, state: scope.run(() => useResourceDirectory(snapshot)) };
}

test("Agent-only review keeps cross-page selections, excludes SSH and resets after the last deselection", async t => {
  const { state } = directory(t);
  state.toggleNode("router");
  state.toggleNode("agent0");
  state.query.value.page = 2;
  state.togglePageAgents();
  assert.equal(state.selectedNodeIds.value.length, 3);
  assert.equal(state.offPageSelectionCount.value, 1);
  state.selectedOnly.value = true;
  assert.equal(state.page.value.page, 1);
  assert.deepEqual(state.visibleIds.value, ["agent0", "agent19", "agent20"]);
  state.query.value.keyword = "agent20";
  assert.deepEqual(state.visibleIds.value, ["agent20"]);
  state.resetFilters();
  assert.equal(state.selectedOnly.value, false);
  assert.equal(state.selectedNodeIds.value.length, 3);
  state.selectedOnly.value = true;
  state.togglePageAgents();
  await nextTick();
  assert.equal(state.selectedOnly.value, false);
  assert.equal(state.selectedNodeIds.value.length, 0);
  assert.equal(state.page.value.total, 22);
});

test("a dashboard refresh removes deleted node filters and invalid Agent selections across tabs", async t => {
  const { state, snapshot } = directory(t);
  state.selectAllAgents();
  state.activeTab.value = "defines";
  state.query.value.nodeId = "agent1";
  state.query.value.family = "ipv4";
  state.activeTab.value = "nodes";
  state.query.value.page = 2;
  const old = snapshot.value.inventory;
  snapshot.value = { ...snapshot.value, inventory: { ...old, nodes: old.nodes.slice(3).map(node =>
    node.id === "agent2" ? { ...node, transport: "ssh" } : node) } };
  await nextTick();
  assert.equal(state.selectedNodeIds.value.length, 18);
  assert.equal(state.query.value.page, 1);
  state.activeTab.value = "defines";
  assert.equal(state.query.value.nodeId, "");
  assert.equal(state.query.value.family, "ipv4");
});
