import test from "node:test";
import assert from "node:assert/strict";
import { blockedPolicySteps } from "../packages/contracts/src/policy-order.js";
import { checkProtocolSteps, checkSessionSteps, checkOspfSteps } from "../src/policy-order.js";

const form = { type: "form" };
const fn = { type: "function", functionId: "rejectBogon", action: "reject" };
const action = { ...fn, action: "execute", functionId: "setMed" };
const wrong = { mode: "combined", steps: [action, form, fn], formAction: "all" };
const valid = { ...wrong, steps: [action, fn, form] };

test("only an unconditional action with trailing steps blocks submission", () => {
  assert.equal(blockedPolicySteps(wrong).index, 1);
  assert.match(blockedPolicySteps({ ...wrong, formAction: "none" }).message, /无条件拒绝/);
  for (const policy of [valid, { ...wrong, formAction: "cidr" }, { ...wrong, mode: "custom" }]) {
    assert.equal(blockedPolicySteps(policy), null);
  }
});

test("candidate checks cover enabled protocols and allow retiring legacy policies", () => {
  const invalid = { code: "UNREACHABLE_POLICY_STEP", status: 400 };
  const session = { enabled: true, channels: { ipv4: { enabled: false }, ipv6: { enabled: true, importPolicy: valid, exportPolicy: wrong } } };
  assert.throws(() => checkSessionSteps(session), invalid);
  checkSessionSteps({ ...session, enabled: false });
  const config = { enabled: true, versions: ["ospfv3"], importPolicies: { ospfv3: wrong }, exportPolicies: {} };
  assert.throws(() => checkOspfSteps({ nodeConfigs: [config] }), invalid);
  checkOspfSteps({ nodeConfigs: [{ ...config, enabled: false }] });
  for (const protocol of [
    { importPolicy: wrong }, { peerTable: {}, exportPolicy: wrong },
    { ipv4: false, ipv6: true, exportPolicies: { ipv6: { mode: "visual", policy: wrong } } },
  ]) {
    assert.throws(() => checkProtocolSteps({ ...protocol, enabled: true }), invalid);
    checkProtocolSteps({ ...protocol, enabled: false });
  }
});
