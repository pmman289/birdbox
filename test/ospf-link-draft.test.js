import assert from "node:assert/strict";
import test from "node:test";
import { appendOspfLink, enableEndpoint, validateLinkDraft } from "../apps/web/src/ospf/link-draft.ts";

const draft = { from: "a", to: "b", localInterface: " eth0 ", remoteInterface: "eth1", area: " " };
const source = (id, name) => id === "a" && name === "eth0" ? "discovered" : "manual";

test("invalid OSPF pairs cannot enter the draft even if a connection disappears while a form is open", () => {
  for (const invalid of [{ to: "" }, { from: "b" }, { localInterface: " " }, { remoteInterface: "" }]) {
    const input = { ...draft, ...invalid };
    assert.ok(validateLinkDraft(input));
    assert.throws(() => appendOspfLink([], "edge", input, source));
  }
});

test("parallel OSPF links in reverse inherit cost while shared interfaces keep separate settings", () => {
  const [original] = appendOspfLink([], "one", draft, source);
  assert.equal(original.localInterface, "eth0");
  assert.equal(original.localInterfaceSource, "discovered");
  assert.equal(original.remoteInterfaceSource, "manual");
  assert.equal(original.area, "0.0.0.0");
  assert.notEqual(original.localOptions, original.remoteOptions);
  original.localOptions.checkLink = false;
  original.cost = 85;
  const [prior, added] = appendOspfLink([original], "two", {
    from: "b", to: "a", localInterface: "eth2", remoteInterface: "eth0", area: "1",
  }, source);
  assert.equal(added.cost, 85);
  assert.equal(added.area, "1");
  assert.equal(added.localOptions.type, "ptp");
  assert.equal(added.remoteOptions.type, "ptmp");
  assert.equal(prior.localOptions.type, "ptmp");
  assert.equal(prior.localOptions.checkLink, false);
  assert.equal(prior.remoteOptions.type, "ptp");
  assert.equal(original.localOptions.type, "ptp");
});

test("sharing a legacy interface preserves the untouched end and does not rewrite unrelated links", () => {
  const [legacy] = appendOspfLink([], "legacy", draft, source);
  delete legacy.remoteOptions;
  delete legacy.localOptions;
  const [other] = appendOspfLink([], "other", { ...draft, from: "c", to: "d" }, source);
  const [prior, unchanged, added] = appendOspfLink([legacy, other], "new", {
    ...draft, to: "c", remoteInterface: "eth7",
  }, source);
  assert.equal(prior.localOptions.type, "ptmp");
  assert.equal(prior.remoteOptions.type, "ptp");
  assert.equal(added.localOptions.type, "ptmp");
  assert.equal(added.remoteOptions.type, "ptp");
  assert.equal(unchanged, other);
});

test("connecting nodes re-enables existing OSPF settings and creates independent policy defaults", () => {
  const a = enableEndpoint("a", "192.0.2.1");
  const b = enableEndpoint("b", null);
  assert.notEqual(a.importPolicies.ospfv2.steps, a.importPolicies.ospfv3.steps);
  assert.notEqual(a.exportPolicies.ospfv2.steps, b.exportPolicies.ospfv2.steps);
  const disabled = { ...a, enabled: false, bfd: true, versions: ["ospfv3"] };
  assert.deepEqual(enableEndpoint("a", "192.0.2.2", disabled), { ...disabled, enabled: true });
  assert.equal(disabled.enabled, false);
});
