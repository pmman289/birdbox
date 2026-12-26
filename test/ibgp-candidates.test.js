import assert from "node:assert/strict";
import test from "node:test";
import { setupResourceApi } from "./helpers/resource-api.js";
import { makeIbgpAdjacencyId } from "../src/ibgp-domain.js";

const candidate = () => ({
  id: "mesh", name: "Core", asn: 64512,
  members: [{ nodeId: "one", address: "192.0.2.1" }, { nodeId: "two", address: "192.0.2.2" }],
  adjacencies: [{ id: "pair", leftNodeId: "one", rightNodeId: "two", leftSessionId: "left", rightSessionId: "right" }],
});
const accepted = (p) => ({
  ...p.domain, sessionUpdates: p.sessions, inventoryRevision: p.inventoryRevision,
  mode: "apply", previewId: p.previewId, candidateHash: p.candidateHash,
});
async function preview(h, body) {
  const response = await h.request("POST", "/api/ibgp-domains/preview", body);
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}
async function create(t) {
  const h = await setupResourceApi(t);
  const p = await preview(h, candidate());
  const saved = await h.request("POST", "/api/ibgp-domains", accepted(p));
  assert.equal(saved.statusCode, 201, saved.body);
  h.calls.length = 0;
  return h;
}

test("invalid iBGP edits cannot discard adjacencies or silently apply unknown session patches", async (t) => {
  const h = await create(t);
  const before = await h.store.read();
  for (const body of [
    { adjacencies: null }, { adjacencies: {} }, { members: 0 }, { sessionUpdates: "bad" },
    { sessionUpdates: [null] }, { sessionUpdates: [{ id: "absent" }] },
    { sessionUpdates: [{ id: "left" }, { id: "left" }] },
    { sessionUpdates: [{ id: "left", nodeId: "two" }] },
    { adjacencies: [{ ...candidate().adjacencies[0], enabled: "false" }] },
  ]) {
    const response = await h.request("PUT", "/api/ibgp-domains/mesh", body);
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(await h.store.read(), before);
});

test("iBGP endpoint defaults follow member edits, explicit overrides and peer identities survive reversal", async (t) => {
  const h = await create(t);
  const before = await h.store.read();
  const updated = candidate();
  updated.members[0].address = "192.0.2.11";
  updated.sessionUpdates = [{ id: "right", localAddress: "192.0.2.22" }];
  const edit = await preview(h, updated);
  assert.match(edit.configs.find((item) => item.nodeId === "one").config, /local 192\.0\.2\.11 port/);
  assert.match(edit.configs.find((item) => item.nodeId === "two").config, /neighbor 192\.0\.2\.11 port/);
  const result = await h.request("PUT", "/api/ibgp-domains/mesh", accepted(edit));
  assert.equal(result.statusCode, 200, result.body);
  const reverse = await preview(h, {
    ...edit.domain, adjacencies: [{ leftNodeId: "two", rightNodeId: "one" }],
    members: [updated.members[0], { nodeId: "two", address: "192.0.2.20" }],
  });
  assert.equal(reverse.sessions.find((item) => item.nodeId === "two").localAddress, "192.0.2.22");
  assert.deepEqual(reverse.sessions.map((item) => item.peerId), before.sessions.map((item) => item.peerId));
});

test("rewiring an iBGP adjacency must not reuse a session template bound to a different neighbor", async (t) => {
  const h = await create(t);
  await h.store.mutate((state) => {
    state.nodes.push({ ...state.nodes[0], id: "three", name: "Three", routerId: "192.0.2.3" });
  });
  const changed = candidate();
  changed.members.push({ nodeId: "three", address: "192.0.2.3" });
  Object.assign(changed.adjacencies[0], { rightNodeId: "three", rightSessionId: "new_right" });
  const response = await h.request("POST", "/api/ibgp-domains/preview", changed);
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.json().error, /其他节点对/);
  assert.deepEqual(h.calls, []);
});

test("iBGP long identifiers and identical remote labels generate distinct stable sessions", async (t) => {
  const h = await setupResourceApi(t);
  await h.store.mutate((state) => {
    state.nodes.push({ ...state.nodes[1], id: "three", routerId: "192.0.2.3" });
  });
  const input = candidate();
  const long = "a".repeat(63);
  assert.notEqual(makeIbgpAdjacencyId(long, "one", "two"), makeIbgpAdjacencyId(long, "one", "three"));
  input.members.push({ nodeId: "three", address: "192.0.2.3" });
  input.adjacencies = ["two", "three"].map((rightNodeId, i) => ({
    id: long + i, leftNodeId: "one", rightNodeId,
  }));
  const p = await preview(h, input);
  const ids = p.sessions.flatMap((item) => [item.id, item.peerId]);
  assert.equal(new Set(ids).size, 8);
  assert.ok(ids.every((id) => id.length <= 64));
  const local = p.sessions.filter((item) => item.nodeId === "one");
  assert.equal(new Set(local.map((item) => item.protocolName)).size, 2);
  assert.equal((await h.request("POST", "/api/ibgp-domains", accepted(p))).statusCode, 201);
  assert.deepEqual((await preview(h, input)).affectedNodeIds, []);
});

test("two simultaneous iBGP applies use one revision and stage only one deployment", async (t) => {
  const h = await create(t);
  const edit = await preview(h, { ...candidate(), sessionUpdates: [{ id: "left", localPort: 2179 }] });
  h.calls.length = 0;
  const responses = await Promise.all([1, 2].map(() => h.request("PUT", "/api/ibgp-domains/mesh", accepted(edit))));
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
  assert.equal(responses.find((item) => item.statusCode === 409).json().code, "STATE_CONFLICT");
  assert.equal(h.calls.filter((call) => call.method === "bird.apply").length, 2);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("iBGP rejects malformed layout writes before any merge and keeps the live revision stable", async (t) => {
  const h = await create(t);
  const path = "/api/ibgp-domains/mesh/layout";
  const before = await h.store.read();
  const first = await h.request("PATCH", path, { layout: { one: { x: 10.25, y: -2.8, locked: true } } });
  assert.equal(first.statusCode, 200, first.body);
  for (const raw of [{ x: 1 }, [], null, { x: false, y: 0 }, { x: 0, y: 1e99 }, { x: 1, y: 2, locked: "true" }]) {
    const response = await h.request("PATCH", path, { layout: { one: { x: 0, y: 0 }, two: raw } });
    assert.equal(response.statusCode, 400, response.body);
  }
  const stale = await h.request("PATCH", path, { layout: { one: { x: 1, y: 5 } }, inventoryRevision: 0 });
  assert.equal(stale.statusCode, 409);
  assert.deepEqual((await h.store.readTopologyLayouts("ibgp"))["domain:mesh"], { one: { x: 10, y: -3, locked: true } });
  assert.equal(h.store.revisionOf(await h.store.read()), h.store.revisionOf(before));
  assert.deepEqual(h.calls, []);
});

test("iBGP renders explicit sources and ports as the opposite neighbor, including after reversal", async (t) => {
  const h = await setupResourceApi(t);
  const sessionUpdates = [
    { id: "left", localAddress: "192.0.2.21", localPort: 2179 },
    { id: "right", localAddress: "192.0.2.22", localPort: 3179 },
  ];
  const plan = await preview(h, { ...candidate(), sessionUpdates });
  const check = (p) => {
    const left = p.sides.find(s => s.nodeId === "one");
    const right = p.sides.find(s => s.nodeId === "two");
    assert.match(left.config, /local 192\.0\.2\.21 port 2179/);
    assert.match(right.config, /neighbor 192\.0\.2\.21 port 2179/);
    assert.match(right.config, /local 192\.0\.2\.22 port 3179/);
    assert.match(left.config, /neighbor 192\.0\.2\.22 port 3179/);
  };
  check(plan);
  const saved = await h.request("POST", "/api/ibgp-domains", accepted(plan));
  assert.equal(saved.statusCode, 201, saved.body);
  const reversed = await preview(h, { ...plan.domain, adjacencies: [{ leftNodeId: "two", rightNodeId: "one" }] });
  check(reversed);
  assert.deepEqual(reversed.affectedNodeIds, []);
});

test("iBGP link-local peer scope belongs to the local host even with different interface names", async (t) => {
  const h = await setupResourceApi(t);
  const body = candidate();
  body.members[0].address = "fe80::1%eth0";
  body.members[1].address = "fe80::2%ens5";
  const sessionUpdates = [
    { id: "left", localAddress: "fe80::11%eth0", bgp: { connectionMode: "direct" } },
    { id: "right", localAddress: "fe80::12%ens5", bgp: { connectionMode: "direct" } },
  ];
  const plan = await preview(h, { ...body, sessionUpdates });
  assert.match(plan.sides.find(s => s.nodeId === "one").config, /neighbor fe80::12%eth0 port/);
  assert.match(plan.sides.find(s => s.nodeId === "two").config, /neighbor fe80::11%ens5 port/);
  const result = await h.request("POST", "/api/ibgp-domains", accepted(plan));
  assert.equal(result.statusCode, 201, result.body);
});

test("iBGP neighbor scopes use the dialing endpoint throughout fe80::/10", async () => {
  const { ibgpNeighborAddress } = await import("../packages/contracts/src/ibgp-address.js");
  for (const base of ["fe80::1", "FE9A::1", "febf::1"]) {
    assert.equal(ibgpNeighborAddress(base + "%remote", "fe80::2%local", "fallback"), base + "%local");
    assert.equal(ibgpNeighborAddress(base + "%remote", "fe80::2", "eth0.3"), base + "%eth0.3");
    assert.equal(ibgpNeighborAddress(base + "%remote", "fe80::2"), base);
  }
  for (const address of ["fe7f::1", "fec0::1", "2001:db8::1", "192.0.2.3"]) {
    assert.equal(ibgpNeighborAddress(address, "fe80::2%local", "fallback"), address);
  }
});
