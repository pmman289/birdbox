import test from "node:test";
import assert from "node:assert/strict";
import { setupResourceApi } from "./helpers/resource-api.js";

test("node metadata edits stay offline, stale editors cannot write, explicit resync checks BIRD and Linux rules", async t => {
  const h = await setupResourceApi(t);
  const preview = await h.request("POST", "/api/source-policies/preview", {
    label: "Mapping", nodeIds: ["one"], groups: [{ egressAddress: "192.0.2.100", sources: ["198.18.10.0/24"] }],
    copyInternalRoutes: false, internalDefineIds: [], enabled: true,
  });
  assert.equal(preview.statusCode, 200, preview.body);
  await h.store.mutate(draft => { draft.sourcePolicies.push(preview.json().resource); });
  const inventoryRevision = h.store.revisionOf(await h.store.read());
  h.calls.length = 0;
  h.failures.set("one:bird.inspect", "offline");
  const updated = await h.request("PUT", "/api/nodes/one", { name: "Renamed", inventoryRevision });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(updated.json().deployment.nodeIds, []);
  assert.equal((await h.request("PUT", "/api/nodes/one", { name: "Stale", inventoryRevision })).statusCode, 409);
  assert.equal((await h.request("PUT", "/api/nodes/one", { socketPath: "/another.ctl" })).statusCode, 409);
  assert.deepEqual(h.calls, []);
  assert.equal((await h.request("PUT", "/api/nodes/one", { resync: true })).statusCode, 422);
  assert.deepEqual(h.calls.map(call => call.method), ["bird.inspect"]);
  h.failures.clear();
  h.calls.length = 0;
  h.outputs.set("one:bird.inspect", "BIRD version 2.17.5\n---BIRDBOX---\n");
  const result = await h.request("PUT", "/api/nodes/one", { resync: true });
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json().deployment.nodeIds, ["one"]);
  assert.deepEqual(h.calls.map(call => call.method), ["bird.inspect", "bird.stage", "bird.apply", "network.ip_rules"]);
  assert.ok(h.calls[3].params.rules.length);
  assert.equal((await h.store.read()).nodes[0].name, "Renamed");
});

test("the original peer revision guards updates and deletion, unused peers never contact a node", async t => {
  const h = await setupResourceApi(t);
  const peer = { name: "External", address: "198.51.100.1", asn: 64542, port: 179 };
  const before = h.store.revisionOf(await h.store.read());
  const created = await h.request("POST", "/api/nodes/one/peers", { ...peer, inventoryRevision: before });
  assert.equal(created.statusCode, 201, created.body);
  const path = "/api/peers/" + created.json().peer.id;
  const inventoryRevision = h.store.revisionOf(await h.store.read());
  assert.equal((await h.request("POST", "/api/nodes/one/peers", { ...peer, name: "Duplicate", inventoryRevision: before })).statusCode, 409);
  const saved = await h.request("PUT", path, { name: "Updated", inventoryRevision });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().deployment.nodeIds, []);
  assert.equal((await h.request("PUT", path, { ...peer, inventoryRevision })).statusCode, 409);
  assert.equal((await h.request("DELETE", path, { inventoryRevision })).statusCode, 409);
  assert.equal((await h.store.read()).peers[0].name, "Updated");
  assert.equal((await h.request("DELETE", path)).statusCode, 200);
  assert.deepEqual((await h.store.read()).peers, []);
  assert.deepEqual(h.calls, []);
});
