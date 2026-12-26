import assert from "node:assert/strict";
import test from "node:test";
import { setupResourceApi } from "./helpers/resource-api.js";
import { normalizeOspfDomain, toOspfDomainModel } from "../src/ospf.js";

const candidate = () => ({
  id: "core", name: "Core",
  nodeConfigs: ["one", "two"].map((nodeId) => ({ nodeId, versions: ["ospfv2"] })),
  links: [{
    id: "pair", fromNodeId: "one", toNodeId: "two", localInterface: "eth0", remoteInterface: "eth1",
    authentication: "md5", localOptions: { password: "left-test-key" }, remoteOptions: { password: "right-test-key" },
  }],
});
const accepted = (p) => ({
  ...p.domain, mode: "apply", inventoryRevision: p.inventoryRevision, previewId: p.previewId, candidateHash: p.candidateHash,
});
async function preview(h, body) {
  const response = await h.request("POST", "/api/ospf/preview", body);
  assert.equal(response.statusCode, 200, response.body);
  assert.doesNotMatch(response.body, /(?:left|right|shared)-test-key/);
  return response.json();
}
async function create(t) {
  const h = await setupResourceApi(t);
  const p = await preview(h, candidate());
  const result = await h.request("POST", "/api/ospf", accepted(p));
  assert.equal(result.statusCode, 201, result.body);
  h.calls.length = 0;
  return h;
}

test("compact OSPF endpoint reversal keeps each masked key on its owner and new endpoints need fresh credentials", async (t) => {
  const h = await create(t);
  const original = (await h.request("GET", "/api/ospf")).json().domains[0];
  const { localOptions, remoteOptions } = original.links[0];
  const changed = candidate();
  changed.links = [{ id: "pair", fromNodeId: "two", toNodeId: "one", localInterface: "eth1",
    remoteInterface: "eth0", authentication: "md5", localOptions, remoteOptions }];
  const reversed = await preview(h, changed);
  const saved = await h.request("PUT", "/api/ospf/core", accepted(reversed));
  assert.equal(saved.statusCode, 200, saved.body);
  const link = (await h.store.read()).ospfDomains[0].links[0];
  assert.equal(link.localOptions.password, "right-test-key");
  assert.equal(link.remoteOptions.password, "left-test-key");
  await h.store.mutate((state) => {
    state.nodes.push({ ...state.nodes[0], id: "three", name: "Three", routerId: "192.0.2.3" });
  });
  h.calls.length = 0;
  changed.nodeConfigs.push({ nodeId: "three", versions: ["ospfv2"] });
  changed.links[0].toNodeId = "three";
  const failed = await h.request("POST", "/api/ospf/preview", changed);
  assert.equal(failed.statusCode, 400, failed.body);
  assert.equal(failed.json().code, "CREDENTIAL_SOURCE_MISSING");
  assert.deepEqual(h.calls, []);
});

test("OSPF object authentication is honored in compact and structured inputs, never silently disabled", async (t) => {
  const h = await setupResourceApi(t);
  const input = candidate();
  const link = input.links[0];
  delete link.localOptions;
  delete link.remoteOptions;
  link.authentication = { method: "md5", password: "shared-test-key" };
  const p = await preview(h, input);
  assert.ok(p.configs.every((config) => config.config.includes("authentication cryptographic")));
  const editor = structuredClone(p.domain);
  editor.links[0].authentication = link.authentication;
  for (const endpoint of editor.links[0].endpoints) delete endpoint.options.password;
  const next = await preview(h, editor);
  assert.equal((await h.request("POST", "/api/ospf", accepted(next))).statusCode, 201);
  const saved = (await h.store.read()).ospfDomains[0].links[0];
  assert.equal(saved.localOptions.password, "shared-test-key");
  assert.equal(saved.remoteOptions.password, "shared-test-key");
  assert.equal(saved.authentication, "md5");
});

test("invalid OSPF topology or authentication never clears existing links or reaches an Agent", async (t) => {
  const h = await create(t);
  const before = await h.store.read();
  for (const edit of [
    { links: null }, { links: "bad" }, { members: null }, { areas: {} }, { nodeConfigs: false },
    { links: [{ ...candidate().links[0], authentication: "incorrect" }] },
    { links: [{ ...candidate().links[0], endpoints: [null, 5] }] },
    { nodeConfigs: [{ nodeId: "one", versions: ["ospfv2", "bad"] }] },
    { nodeConfigs: [{ nodeId: "one", importPolicies: { ospfv2: { mode: ["custom"] } } }] },
    { nodeConfigs: [{ nodeId: "one", importPolicies: { ospfv2: { mode: "combined", steps: [{ type: "function", action: "bad" }] } } }] },
    { nodeConfigs: [{ nodeId: "one", areaOptions: { "0.0.0.0": { networks: [{ prefix: "192.0.2.0/24/extra" }] } } }] },
    { layout: { one: { x: 1, y: "not-a-number" } } },
  ]) {
    const response = await h.request("PUT", "/api/ospf/core", { ...candidate(), ...edit });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.deepEqual(await h.store.read(), before);
  assert.deepEqual(h.calls, []);
});

test("OSPF detects draft replacement during preflight, releases locks and keeps the newer draft", { timeout: 10000 }, async (t) => {
  const h = await setupResourceApi(t);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  h.failures.set("one:bird.stage", async () => { entered.resolve(); await gate.promise; return null; });
  const pending = h.request("POST", "/api/ospf/preview", { ...candidate(), draftSavedAt: null });
  await entered.promise;
  try {
    assert.equal(h.coordinator.locked, false);
    const saved = await h.request("POST", "/api/ospf", { ...candidate(), mode: "draft", name: "Newer", draftSavedAt: null });
    assert.equal(saved.statusCode, 200, saved.body);
  } finally {
    gate.resolve();
  }
  const response = await pending;
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().code, "STATE_CONFLICT");
  assert.equal((await h.store.readOspfDraft("core")).domain.name, "Newer");
  assert.equal((await h.store.read()).ospfDomains.length, 0);
  assert.equal(await h.coordinator.withRuntimeLock("one", () => 42), 42);
  assert.ok(h.calls.every((call) => call.method === "bird.stage"));
});

test("OSPF review cannot be submitted against a different draft version or URL identity", async (t) => {
  const h = await create(t);
  const plan = await preview(h, { ...candidate(), name: "Edited" });
  h.calls.length = 0;
  for (const patch of [{ draftSavedAt: "changed" }, { id: "another" }]) {
    const response = await h.request("PUT", "/api/ospf/core", { ...accepted(plan), ...patch });
    assert.equal(response.statusCode, 409, response.body);
  }
  assert.deepEqual(h.calls, []);
  assert.equal((await h.store.read()).ospfDomains[0].name, "Core");
});

test("an unexpected OSPF preflight exception is isolated, redacted and invalidates the whole apply ticket", async (t) => {
  const h = await setupResourceApi(t);
  const second = Promise.withResolvers();
  t.mock.method(h.deploymentService, "preflight", async (node) => {
    if (node.id === "one") {
      await second.promise;
      throw new Error("internal-private-diagnostic");
    }
    second.resolve();
    return { ok: true, stdout: "", stderr: "" };
  });
  const plan = await preview(h, candidate());
  assert.equal(plan.valid, false);
  assert.doesNotMatch(JSON.stringify(plan), /internal-private-diagnostic/);
  assert.deepEqual(plan.configs.map((c) => [c.nodeId, c.checked, c.validation.ok]),
    [["one", true, false], ["two", true, true]]);
  assert.deepEqual(plan.diagnostics.map((d) => [d.nodeId, d.code]), [["one", "NODE_PREFLIGHT_ERROR"]]);
  const response = await h.request("POST", "/api/ospf", accepted(plan));
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().code, "OSPF_PREVIEW_STALE");
  assert.deepEqual((await h.store.read()).ospfDomains, []);
  assert.deepEqual(h.calls, []);
});

test("OSPF layouts validate every included member before merge, ignoring removed cards", async (t) => {
  const h = await create(t);
  for (const path of ["/api/ospf/layout", "/api/ospf/core/layout"]) {
    const invalid = await h.request("PATCH", path, { layout: { one: { x: 5, y: 5 }, two: { x: null, y: 2 } } });
    assert.equal(invalid.statusCode, 400, invalid.body);
    const response = await h.request("PATCH", path, { layout: { one: { x: 5, y: 5 }, removed: {} } });
    assert.equal(response.statusCode, 200, response.body);
    const stale = await h.request("PATCH", path, { inventoryRevision: 0, layout: { one: { x: 9, y: 9 } } });
    assert.equal(stale.statusCode, 409);
  }
  const layouts = await h.store.readTopologyLayouts("ospf");
  assert.deepEqual(layouts.global, { one: { x: 5, y: 5, locked: false } });
  assert.deepEqual(layouts["domain:core"], layouts.global);
  assert.deepEqual(h.calls, []);
});

test("structured OSPF rejects duplicate areas, unattached virtual links and unknown prefix kinds", () => {
  const input = toOspfDomainModel(normalizeOspfDomain(candidate()));
  const [area] = input.areas;
  const second = { ...area, id: "other" };
  assert.throws(() => normalizeOspfDomain({ ...input, areas: [area, second] }), /Area .*重复/);
  assert.throws(() => normalizeOspfDomain({ ...input, areas: [{ ...area, prefixes: [{ prefix: "192.0.2.0/24", kind: "other" }] }] }), /前缀类型/);
  const virtual = { ...second, area: "0.0.0.1", virtualLinks: [{ id: "192.0.2.4", nodeId: "missing" }] };
  assert.throws(() => normalizeOspfDomain({ ...input, areas: [area, virtual] }), /虚链路必须属于域成员/);
  assert.throws(() => normalizeOspfDomain({ ...input, areas: [{ ...area, virtualLinks: {} }] }), /虚链路必须是数组/);
  const trimmed = normalizeOspfDomain({ ...input, areas: [{ ...area, id: ` ${area.id}`, area: `${area.area} ` }] });
  assert.deepEqual(trimmed.areas, input.areas);
});

test("a compact two-node link never installs its inferred area on an unrelated third member on round-trip", async (t) => {
  const h = await setupResourceApi(t);
  await h.store.mutate((state) => {
    state.nodes.push({ ...state.nodes[1], id: "three", name: "Three", routerId: "192.0.2.3" });
  });
  const source = candidate();
  source.nodeConfigs.push({ nodeId: "three", versions: ["ospfv2"] });
  const plan = await preview(h, source);
  const unused = plan.configs.find(item => item.nodeId === "three");
  assert.equal(unused.checked, false);
  assert.doesNotMatch(unused.config, /protocol ospf/);
  h.calls.length = 0;
  const applied = await h.request("POST", "/api/ospf", accepted(plan));
  assert.equal(applied.statusCode, 201, applied.body);
  assert.deepEqual(applied.json().deployment.nodeIds, ["one", "two"]);
  assert.equal(h.calls.some(call => call.nodeId === "three"), false);
  const saved = (await h.store.read()).ospfDomains[0];
  assert.deepEqual(saved.nodeConfigs.map(item => item.areaOptions), [{}, {}, {}]);
  const next = await preview(h, applied.json().domain);
  assert.deepEqual(next.configs.map(item => item.config), plan.configs.map(item => item.config));
  assert.ok(next.configs.every(item => !item.checked));
  assert.equal(next.candidateHash, plan.candidateHash);
});
