import test from "node:test";
import assert from "node:assert/strict";
import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import { retirementText } from "../packages/contracts/src/retirements.js";
import { normalizeOspfDomain, toOspfDomainModel } from "../src/ospf.js";
import { setupResourceApi } from "./helpers/resource-api.js";

const draftsKey = "inventory_ospf_drafts";
const member = (nodeId, routerId, neighbor, password) => ({
  nodeId, routerId, enabled: true, versions: ["ospfv2"], areaOptions: { "0.0.0.0": {} },
  virtualLinks: [{ id: neighbor, area: "1.1.1.1", authentication: "simple", password }],
});
const one = member("one", "198.51.100.11", "192.0.2.2", "retired");
const two = member("two", "192.0.2.2", "198.51.100.11", "peer-old");
const other = member("two", "192.0.2.2", "198.51.100.11", "keep");
const shared = normalizeOspfDomain({
  id: "shared", name: "Shared",
  nodeConfigs: [one, { ...two, virtualLinks: [
    ...two.virtualLinks, { ...two.virtualLinks[0], id: "203.0.113.30", password: "survive" },
  ] }],
  links: [{
    id: "edge", fromNodeId: "one", toNodeId: "two", localInterface: "eth1", remoteInterface: "eth2",
    authentication: "simple", localOptions: { password: "local" }, remoteOptions: { password: "remote" },
  }],
  layout: { one: { x: 10, y: 20 }, two: { x: 30, y: 40 } },
});

async function setup(t) {
  const h = await setupResourceApi(t);
  const service = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock,
  });
  const revision = h.store.revisionOf(await h.store.read());
  return { ...h, service, revision };
}

test("OpenWrt Agent handoff includes the appliance checks and never records installation paths", async t => {
  const h = await setup(t);
  const prepared = await h.store.retirements.prepare({
    id: "router_a", transport: "agent", deploymentMode: "include", mainConfigPath: "/etc/bird.conf",
  }, false, "22222222-1111-4444-8888-000000000000");
  const text = retirementText(prepared.value[0]);
  assert.match(text, /OpenWrt/);
  assert.match(text, /birdbox-agent/);
  assert.doesNotMatch(text, /authorized_keys|\/etc\/bird.conf/);
});

for (const force of [false, true]) {
  test(`${force ? "forced" : "normal"} node removal trims both OSPF draft shapes in the inventory transaction`, async t => {
    const h = await setup(t);
    await h.store.saveOspfDraft(shared, h.revision);
    await h.store.saveOspfDraft(toOspfDomainModel({ ...shared, id: "structured" }), h.revision);
    await h.store.saveOspfDraft(normalizeOspfDomain({ id: "stale", name: "Stale", nodeConfigs: [one] }), null);
    await h.store.saveOspfDraft(normalizeOspfDomain({ id: "other", name: "Other", nodeConfigs: [other] }), h.revision);
    const before = await h.database.readState(draftsKey);
    const write = t.mock.method(h.database, "replaceState");
    const { state } = await h.service.decommission("one", force);
    const after = await h.database.readState(draftsKey);
    assert.deepEqual(state.nodes.map(node => node.id), ["two"]);
    assert.equal(h.calls.length === 0, force);
    const commit = write.mock.calls.find(call => call.arguments[0] === "inventory");
    assert.ok(commit.arguments.slice(3).some(change => change.key === "inventory_retirements"));
    const [retired] = await h.store.retirements.list();
    assert.equal(retired.nodeId, "one");
    assert.equal(retired.managedConfig, force ? "manual" : "cleared");
    assert.equal(retired.checkedAt, null);
    assert.doesNotMatch(JSON.stringify(retired), /password|token|configPath|peer-old|198\.51/i);
    await assert.rejects(h.store.retirements.confirm(retired.requestId, "two"), { code: "RETIREMENT_NOT_FOUND" });
    const confirmed = await h.store.retirements.confirm(retired.requestId, "one");
    assert.ok(confirmed.checkedAt);
    assert.deepEqual(await h.store.retirements.confirm(retired.requestId, "one"), confirmed);
    assert.ok(commit.arguments.slice(3).some(change => change.key === draftsKey && change.expectedRevision === before.revision));
    assert.equal(after.revision, before.revision + 1);
    assert.deepEqual(after.value.other, before.value.other);
    assert.equal(after.value.stale.inventoryRevision, null);
    assert.deepEqual(after.value.stale.domain.nodeConfigs, []);
    for (const id of ["shared", "structured", "stale"]) {
      const draft = after.value[id];
      assert.ok(draft.savedAt > before.value[id].savedAt);
      await assert.rejects(h.store.readOspfDraft(id, before.value[id].savedAt), { code: "STATE_CONFLICT" });
      assert.doesNotMatch(JSON.stringify(draft.domain), /retired|peer-old|"local"|"remote"/);
    }
    for (const id of ["shared", "structured"]) {
      const draft = after.value[id];
      assert.equal(draft.inventoryRevision, h.revision + 1);
      assert.deepEqual(draft.domain.links, []);
      assert.deepEqual(Object.keys(draft.domain.layout), ["two"]);
      const model = toOspfDomainModel(normalizeOspfDomain(draft.domain));
      assert.deepEqual(model.members.map(item => item.nodeId), ["two"]);
      assert.deepEqual(model.areas.flatMap(area => area.virtualLinks).map(link => link.password), ["survive"]);
      assert.deepEqual(model.nodeConfigs[0].virtualLinks.map(link => link.password), ["survive"]);
    }
  });
}

for (const existing of [false, true]) {
  test(`a concurrent OSPF draft ${existing ? "edit" : "insert"} cannot race node removal`, async t => {
    const h = await setup(t);
    if (existing) await h.store.saveOspfDraft(shared, h.revision);
    h.failures.set("one:bird.stage", async () => {
      h.failures.delete("one:bird.stage");
      await h.store.saveOspfDraft({ ...shared, name: "Concurrent" }, h.revision);
    });
    await assert.rejects(h.service.decommission("one", false), { code: "STATE_CONFLICT" });
    assert.deepEqual(await h.store.retirements.list(), []);
    assert.equal((await h.store.read()).nodes.length, 2);
    assert.equal((await h.store.readOspfDraft(shared.id)).domain.name, "Concurrent");
    assert.equal((await h.deploymentService.readJournal()).active, null);
  });
}
