import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { validateInventory } from "../src/bird.ts";
import { toOspfDomainModel } from "../src/ospf-model.ts";
import { domainSignature, emptyInterfaceOptions } from "../apps/web/src/ospf/domain-signature.ts";
import {
  domainLink, domainSelection, editorLink, readDomains, rebaseDomain,
} from "../apps/web/src/ospf/domain-draft.ts";

const active = { id: "a", name: "Active" };
const changed = { ...active, name: "Draft" };
const only = { id: "b", name: "Not yet applied" };
const snapshot = readDomains({
  domains: [active, only], inventory: { ospfDomains: [active] }, inventoryRevision: 9,
  drafts: {
    a: { domain: changed, inventoryRevision: 9, savedAt: "first" },
    b: { domain: only, inventoryRevision: 8, savedAt: "second" },
  },
});

test("selecting OSPF domains restores only that domain's draft version and application status", () => {
  const savedOnly = domainSelection(snapshot, "b");
  assert.equal(savedOnly.applied, false);
  assert.equal(savedOnly.conflict, true);
  assert.equal(savedOnly.revision, 8);
  assert.equal(savedOnly.draftSavedAt, "second");
  assert.equal(domainSelection(snapshot, "b", true).revision, 9);
  const first = domainSelection(snapshot, "a");
  assert.equal(first.applied, true);
  assert.equal(first.domain, changed);
  assert.equal(first.conflict, false);
  assert.equal(first.revision, 9);
  assert.equal(first.draftSavedAt, "first");
  const latest = domainSelection(snapshot, "a", true);
  assert.equal(latest.domain, active);
  assert.equal(latest.useActiveCredentials, true);
});

test("retaining edits reuses credentials from the selected source while comparing both remote versions", () => {
  const latest = domainSelection(snapshot, "a", true);
  assert.deepEqual(rebaseDomain(latest, false), { stored: false, baseline: active, useActiveCredentials: true });
  assert.deepEqual(rebaseDomain(latest, true), { stored: true, baseline: changed, useActiveCredentials: false });
  const removed = domainSelection(readDomains({ domains: [], inventoryRevision: 10 }), "a", true);
  assert.equal(removed.domain, undefined);
  assert.equal(removed.draftSavedAt, null);
  assert.equal(rebaseDomain(removed, true).stored, false);
});

test("legacy domain lists do not need draft metadata or depend on inherited names", () => {
  const legacy = readDomains({ domains: [active], inventory: { ospfDomains: [] } });
  assert.equal(domainSelection(legacy, "a").applied, true);
  assert.equal(domainSelection(legacy, "a").conflict, false);
  assert.equal(domainSelection(legacy, "constructor").stored, false);
  const mixed = readDomains({ domains: [active, only], drafts: { b: snapshot.drafts.b } });
  assert.deepEqual([...mixed.activeIds], ["a"]);
});

test("the OSPF editor keeps endpoint-specific credentials, passive state and interface provenance", () => {
  const link = {
    id: "l", fromNodeId: "a", toNodeId: "b", area: "0.0.0.1", passive: true,
    cost: 5, hello: 10, dead: 40, authentication: "md5", options: {},
    localInterface: "eth0", remoteInterface: "eth1",
    localOptions: { password: "local" }, remoteOptions: { password: "remote" },
    localInterfaceSource: "discovered", remoteInterfaceSource: "manual",
  };
  assert.deepEqual(domainLink(editorLink(link)), link);
  assert.equal(editorLink({ ...link, authentication: { method: "ipsec" } }).auth, "ipsec");
});

test("rebasing an unchanged OSPF domain ignores derived endpoints, layout and editor ordering", () => {
  const fixture = JSON.parse(readFileSync(new URL("../scripts/fixtures/ospf-demo.json", import.meta.url), "utf8"));
  const server = toOspfDomainModel(validateInventory(fixture).ospfDomains[0]);
  const original = structuredClone(server);
  const draft = {
    id: server.id,
    name: server.name,
    layout: {},
    nodeConfigs: server.nodeConfigs.toReversed(),
    links: server.links.toReversed().map(link => domainLink(editorLink(link))),
  };
  assert.ok(server.links[0].endpoints && server.links[0].areaId);
  assert.equal(domainSignature(draft), domainSignature(server));
  assert.deepEqual(server, original);
  const changed = structuredClone(draft);
  changed.links[0].cost++;
  assert.notEqual(domainSignature(changed), domainSignature(server));
  const nodeChange = structuredClone(draft);
  nodeChange.nodeConfigs[0].protocolOptions.stubRouter = !nodeChange.nodeConfigs[0].protocolOptions.stubRouter;
  assert.notEqual(domainSignature(nodeChange), domainSignature(server));
  const policyChange = structuredClone(draft);
  policyChange.nodeConfigs[0].importPolicies.ospfv2.steps = [{ type: "filter", filterId: "inbound" }];
  assert.notEqual(domainSignature(policyChange), domainSignature(server));
});

test("opening legacy OSPF options preserves both endpoints and detects one-sided credential edits", () => {
  const options = { password: "********", passwordOptions: { id: 1, generateFrom: "2025-04-01" } };
  const link = { id: "lab", fromNodeId: "a", toNodeId: "b", area: "0", authentication: "md5", options };
  const legacy = { id: "test", name: "Domain", links: [link], nodeConfigs: [{ nodeId: "a" }, { nodeId: "b" }] };
  const saved = domainSignature(legacy);
  const edited = structuredClone(legacy);
  edited.nodeConfigs[0].areaOptions = { 0: {} };
  edited.links[0].remoteOptions = { ...emptyInterfaceOptions(), ...options };
  assert.equal(domainSignature(edited), saved);
  edited.links[0].remoteOptions = { password: options.password };
  assert.notEqual(domainSignature(edited), saved, "explicit endpoint without timing must not inherit legacy timing");
  edited.links[0].remoteOptions = { ...options, password: "changed" };
  assert.notEqual(domainSignature(edited), saved);
  assert.equal(domainSignature(legacy), saved);
});
