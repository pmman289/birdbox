import assert from "node:assert/strict";
import test from "node:test";
import { setupResourceApi } from "./helpers/resource-api.js";

const direct = { label: "Edge", name: "edge_connect", ipv4: true, ipv6: false, nodeId: "one", interfaces: ["eth0"] };
const reviewed = (p) => ({
  ...p.resource, mode: "apply", inventoryRevision: p.inventoryRevision,
  previewId: p.previewId, candidateHash: p.candidateHash,
});
async function preview(h, patch = {}) {
  const response = await h.request("POST", "/api/directs/preview", { ...direct, ...patch });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().valid, true);
  return response.json();
}

test("partial review requests on every apply route never fall back to an unreviewed legacy write", async (t) => {
  const h = await setupResourceApi(t), before = await h.store.read();
  for (const [path, code] of [
    ["defines", "DEFINE"], ["functions", "POLICY"], ["filters", "POLICY"], ["rpki", "RPKI"],
    ["source-policies", "SOURCE_POLICY"], ["pipes", "PIPE"], ["statics", "STATIC"],
    ["directs", "PROTOCOL"], ["kernels", "PROTOCOL"], ["sessions/apply", "SESSION"],
    ["ibgp-domains", "IBGP"], ["ospf", "OSPF"],
  ]) {
    for (const patch of [{ candidateHash: "partial" }, { previewId: ["duplicate", "duplicate"] }]) {
      const response = await h.request("POST", "/api/" + path, { ...direct, ...patch });
      assert.equal(response.statusCode, 409, path + " " + response.body);
      assert.equal(response.json().code, code + "_PREVIEW_STALE");
    }
  }
  assert.deepEqual(await h.store.read(), before);
  assert.deepEqual(h.calls, []);
});

test("a review is bound to its collection, route and supplied ID before validation or staging", async (t) => {
  const h = await setupResourceApi(t);
  const p = await preview(h);
  h.calls.length = 0;
  for (const [method, path, patch] of [
    ["POST", "/api/kernels", {}],
    ["POST", "/api/directs", { id: "other" }],
    ["PUT", "/api/directs/other", {}],
    ["POST", "/api/directs", { candidateHash: [p.candidateHash] }],
  ]) {
    const response = await h.request(method, path, { ...reviewed(p), ...patch });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().code, "PROTOCOL_PREVIEW_STALE");
  }
  assert.deepEqual(h.calls, []);
  const saved = await h.request("POST", "/api/directs", reviewed(p));
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(saved.json().inventoryRevision, h.store.revisionOf(await h.store.read()));
  assert.equal(saved.json().resource.id, p.resource.id);
});

test("concurrent submissions commit a reviewed resource exactly once and retire its proof", { timeout: 15000 }, async (t) => {
  const h = await setupResourceApi(t);
  const p = await preview(h);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  h.calls.length = 0;
  h.failures.set("one:bird.stage", async () => { entered.resolve(); await gate.promise; });
  const submit = () => h.request("POST", "/api/directs", reviewed(p));
  const first = submit();
  await entered.promise;
  try {
    const second = await submit();
    assert.equal(second.statusCode, 409, second.body);
  } finally {
    gate.resolve();
  }
  const response = await first;
  assert.equal(response.statusCode, 201, response.body);
  assert.equal((await submit()).json().code, "STATE_CONFLICT");
  const retry = reviewed(p);
  delete retry.inventoryRevision;
  assert.equal((await h.request("POST", "/api/directs", retry)).json().code, "PROTOCOL_PREVIEW_STALE");
  assert.deepEqual((await h.store.read()).directProtocols.map((r) => r.id), [p.resource.id]);
  assert.deepEqual(h.calls.map((call) => call.method), ["bird.stage", "bird.apply"]);
  assert.equal(h.coordinator.locked, false);
});

test("a review which expires while probing a disabled resource cannot commit or strand locks", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await setupResourceApi(t);
  const p = await preview(h, { enabled: false });
  const before = await h.store.read();
  h.calls.length = 0;
  h.failures.set("one:bird.stage", () => { t.mock.timers.tick(300_001); });
  const expired = await h.request("POST", "/api/directs", reviewed(p));
  assert.equal(expired.statusCode, 409, expired.body);
  assert.equal(expired.json().code, "PROTOCOL_PREVIEW_STALE");
  assert.deepEqual(await h.store.read(), before);
  assert.equal(h.store.revisionOf(await h.store.read()), p.inventoryRevision);
  assert.deepEqual(h.calls.map((call) => call.method), ["bird.stage"]);
  assert.equal(h.coordinator.locked, false);
  assert.equal(await h.coordinator.withRuntimeLock("one", () => 123), 123);
  h.failures.clear();
  const fresh = await preview(h, { ...reviewed(p), id: undefined });
  assert.notEqual(fresh.previewId, p.previewId);
  assert.equal((await h.request("POST", "/api/directs", reviewed(fresh))).statusCode, 201);
});

test("masked eBGP credentials cannot cross a peer boundary or survive a malformed channel submission", async (t) => {
  const h = await setupResourceApi(t);
  const peer = async (name, address) => (await h.service.createPeer("one", { name, address, asn: 64520 })).payload.peer;
  const left = await peer("Primary", "192.0.2.11"), right = await peer("Backup", "192.0.2.12");
  const payload = {
    nodeId: "one", peerId: left.id, protocolName: "edge_peer", localAddress: "192.0.2.1",
    localAsn: 64512, localPort: 179, bgp: { authentication: "md5", password: "preview-test-key" },
  };
  const response = await h.request("POST", "/api/sessions/preview", payload);
  assert.equal(response.statusCode, 200, response.body);
  const plan = response.json();
  const input = { ...plan.session, ...reviewed(plan) };
  h.calls.length = 0;
  for (const patch of [{ peerId: right.id }, { id: "other" }]) {
    const result = await h.request("POST", "/api/sessions/apply", { ...input, ...patch });
    assert.equal(result.json().code, "SESSION_PREVIEW_STALE");
    assert.doesNotMatch(result.body, /preview-test-key/);
  }
  for (const channels of ["bad", { ipv4: [] }]) {
    const result = await h.request("POST", "/api/sessions/apply", { ...input, channels });
    assert.equal(result.statusCode, 400, result.body);
  }
  assert.deepEqual(h.calls, []);
  const saved = await h.request("POST", "/api/sessions/apply", input);
  assert.equal(saved.statusCode, 202, saved.body);
  assert.deepEqual(saved.json().deployment.nodeIds, ["one"]);
  assert.equal((await h.store.read()).sessions[0].bgp.password, "preview-test-key");
  const unrelated = await h.request("GET", `/api/sessions/editor-context?nodeId=one&peerId=${right.id}&previewId=${plan.previewId}`);
  assert.equal(unrelated.json().matchesPreview, null);
});

test("a move past either boundary is read-only, and explicit apply still requires its signed digest", async (t) => {
  const h = await setupResourceApi(t);
  const preview = await h.request("POST", "/api/defines/preview", {
    name: "LIMIT_V4", label: "Limit", type: "expression", value: "10", nodeIds: ["one"],
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const input = reviewed(preview.json());
  delete input.candidateHash;
  const rejected = await h.request("POST", "/api/defines", input);
  assert.equal(rejected.json().code, "DEFINE_PREVIEW_STALE");
  delete input.mode;
  const legacy = await h.request("POST", "/api/defines", input);
  assert.equal(legacy.statusCode, 201, legacy.body);
  const { resource, inventoryRevision } = legacy.json();
  h.calls.length = 0;
  for (const direction of ["up", "down"]) {
    const result = await h.request("POST", `/api/defines/${resource.id}/move`, { direction, inventoryRevision });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().inventoryRevision, inventoryRevision);
    assert.equal(result.json().deployment.applied, false);
  }
  assert.equal(h.store.revisionOf(await h.store.read()), inventoryRevision);
  assert.deepEqual(h.calls, []);
});

test("node and peer mutations reject conflicting URL identities and return the actual committed revision", async (t) => {
  const h = await setupResourceApi(t);
  const peer = { address: "192.0.2.23", name: "Upstream", asn: 64514 };
  const created = await h.request("POST", "/api/nodes/one/peers", peer);
  assert.equal(created.statusCode, 201, created.body);
  const { peer: saved, inventoryRevision } = created.json();
  assert.equal(h.store.revisionOf(await h.store.read()), inventoryRevision);
  assert.equal(created.json().deployment.applied, true);
  assert.deepEqual(created.json().deployment.nodeIds, []);
  for (const [method, path, body] of [
    ["PUT", "/api/nodes/one", { id: "two" }],
    ["POST", "/api/nodes/one/peers", { ...peer, nodeId: "two" }],
    ["PUT", "/api/peers/" + saved.id, { nodeId: "two" }],
    ["PUT", "/api/peers/" + saved.id, { id: "missing" }],
  ]) {
    const response = await h.request(method, path, { ...body, inventoryRevision });
    assert.equal(response.json().code, "STATE_CONFLICT", response.body);
  }
  assert.equal(h.store.revisionOf(await h.store.read()), inventoryRevision);
  assert.deepEqual(h.calls, []);
});

test("a Peer create can reserve a unique ID and a lost receipt cannot cause a duplicate", async t => {
  const h = await setupResourceApi(t);
  const route = "/api/nodes/one/peers";
  const candidateId = "peer_" + "a".repeat(24);
  const body = { name: "receipt", address: "198.51.100.10", asn: 64509, candidateId };
  const send = request => h.request("POST", route, request);
  for (const id of ["", "peer", "peer_1234", "node_" + "a".repeat(24), null, [candidateId]]) {
    assert.equal((await send({ ...body, candidateId: id })).statusCode, 400);
  }
  const result = await send(body);
  assert.equal(result.statusCode, 201, result.body);
  assert.equal(result.json().peer.id, candidateId);
  const before = await h.store.read();
  const duplicate = await send({ ...body, name: "changed" });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().code, "STATE_CONFLICT");
  assert.deepEqual(await h.store.read(), before);
  assert.equal(before.peers.filter(peer => peer.id === candidateId).length, 1);
});
