import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { assertAgentRuleBudget } from "../src/bird-source-policy.js";

import {
  normalizeSourcePolicyEgress,
  prepareSourcePolicyEgress,
  renderBirdConfig,
  renderSourcePolicyEgress,
  sourcePolicyGatewayConflicts,
  sourcePolicyGatewayRules,
  sourcePolicyManagedRules,
  sourcePolicyManagedRulesForNode,
  sourcePolicyForNode,
  sourcePolicyManualPlan,
  sourcePolicyRules,
  validateInventory,
} from "../src/bird.js";

const local = {
  id: "local", kind: "managed-node", name: "Local", transport: "local", routerId: "192.0.2.1", listenPort: 179,
};
const remote = {
  id: "remote", kind: "managed-node", name: "Remote", transport: "ssh", sshHost: "remote.example", routerId: "192.0.2.2", listenPort: 179,
};

function resource(overrides = {}) {
  return {
    id: "source_policy_public",
    label: "Public egress",
    enabled: true,
    nodeIds: ["local"],
    rulePriorityBase: 10000,
    copyInternalRoutes: false,
    internalDefineIds: [],
    groups: [{
      id: "gateway_hk",
      egressAddress: "172.20.177.36",
      sources: ["162.141.136.139/32", "162.141.136.138/32"],
      kernelTable: 200,
      ruleSlot: 0,
    }, {
      id: "gateway_us",
      egressAddress: "172.20.177.38",
      sources: ["82.47.33.189/32"],
      kernelTable: 201,
      ruleSlot: 1,
    }],
    ...overrides,
  };
}

function inventory(overrides = {}) {
  return {
    version: 27,
    nodes: [local, remote],
    peers: [],
    defines: [],
    functions: [],
    filters: [],
    rpki: [],
    staticProtocols: [],
    sourcePolicies: [],
    sessions: [],
    ibgpDomains: [],
    ...overrides,
  };
}

test("normalizes exact IPv4 source CIDRs and reserves stable source-policy allocations", () => {
  const normalized = normalizeSourcePolicyEgress(resource({
    groups: [{
      id: "gateway_hk", egressAddress: "172.20.177.36", sources: ["162.141.136.139/24"], kernelTable: 200, ruleSlot: 0,
    }],
  }));
  assert.deepEqual(normalized.groups[0].sources, ["162.141.136.0/24"]);
  assert.throws(
    () => normalizeSourcePolicyEgress(resource({ groups: [{
      id: "bad", egressAddress: "172.20.177.36", sources: ["162.141.136.0/24+"], kernelTable: 200, ruleSlot: 0,
    }] })),
    /IPv4 CIDR/,
  );

  const first = prepareSourcePolicyEgress({ label: "First", nodeIds: ["local"], groups: [{ egressAddress: "172.20.177.36", sources: ["198.51.100.1/32"] }] }, null, [], (prefix) => `${prefix}_one`);
  const second = prepareSourcePolicyEgress({ label: "Second", nodeIds: ["local"], groups: [{ egressAddress: "172.20.177.38", sources: ["198.51.100.2/32"] }] }, null, [first], (prefix) => `${prefix}_two`);
  assert.notEqual(first.rulePriorityBase, second.rulePriorityBase);
  assert.notEqual(first.groups[0].kernelTable, second.groups[0].kernelTable);
  assert.deepEqual(sourcePolicyRules(first).map((rule) => rule.priority), [first.rulePriorityBase]);

  const full = prepareSourcePolicyEgress({
    label: "Full",
    nodeIds: ["local"],
    groups: Array.from({ length: 16 }, (_, index) => ({
      id: `full_${index}`,
      egressAddress: `192.0.2.${index + 1}`,
      sources: [`198.18.${index}.1/32`],
    })),
  }, null, [], (prefix) => `${prefix}_full`);
  const replaced = prepareSourcePolicyEgress({
    label: "Full",
    nodeIds: ["local"],
    groups: [...full.groups.slice(1), { egressAddress: "192.0.2.200", sources: ["198.18.200.1/32"] }],
  }, full, [full], (prefix) => `${prefix}_replacement`);
  assert.doesNotThrow(() => validateInventory(inventory({ nodes: [local], sourcePolicies: [replaced] })));
  assert.equal(replaced.groups.at(-1).ruleSlot, 0);

  const customTable = prepareSourcePolicyEgress({
    label: "Custom table",
    nodeIds: ["local"],
    groups: [{ egressAddress: "172.20.177.40", kernelTable: 50000, sources: ["198.51.100.3/32"] }],
  }, null, [], () => "source_custom");
  assert.equal(customTable.groups[0].kernelTable, 50000);
  assert.throws(
    () => normalizeSourcePolicyEgress(resource({ groups: [{
      id: "reserved", egressAddress: "172.20.177.40", kernelTable: 253, sources: ["198.51.100.4/32"], ruleSlot: 0,
    }] })),
    /内核路由表/,
  );
});

test("rejects source-prefix overlap only where mapping node scopes intersect", () => {
  const left = resource({ nodeIds: ["local"] });
  const right = resource({
    id: "source_policy_remote",
    label: "Remote egress",
    nodeIds: ["remote"],
    rulePriorityBase: 11024,
    groups: [{ id: "remote_gateway", egressAddress: "172.20.177.38", sources: ["162.141.136.0/24"], kernelTable: 202, ruleSlot: 0 }],
  });
  assert.doesNotThrow(() => validateInventory(inventory({ sourcePolicies: [left, right] })));
  assert.throws(
    () => validateInventory(inventory({ sourcePolicies: [{ ...right, nodeIds: ["local"] }, left] })),
    /源 CIDR .*出口映射冲突/,
  );
});

test("renders BIRD tables, recursive defaults, kernel exports, and optional internal pipes", () => {
  const internal = {
    id: "internal_prefixes", nodeIds: ["local"], label: "Internal", name: "INTERNAL_PREFIXES",
    type: "cidr4", entries: ["10.0.0.0/8"], enabled: true,
  };
  const mapped = resource({ copyInternalRoutes: true, internalDefineIds: [internal.id] });
  const state = validateInventory(inventory({ nodes: [local], defines: [internal], sourcePolicies: [mapped] }));
  const config = renderBirdConfig(local, [], [], [], [], state.defines, [], [], state.sourcePolicies);
  assert.match(config, /ipv4 table bb_spe_t_/);
  assert.match(config, /route 0\.0\.0\.0\/0 recursive 172\.20\.177\.36;/);
  assert.match(config, /kernel table 200;/);
  assert.match(config, /protocol pipe bb_spe_p_/);
  assert.match(config, /if net ~ INTERNAL_PREFIXES then accept;/);
  assert.doesNotMatch(config, /persist;/);
});

test("adds underlay exceptions for source-policy gateways and deduplicates shared gateways", () => {
  const current = resource();
  const gateways = sourcePolicyGatewayRules(current);
  assert.equal(gateways.length, 2);
  assert.ok(gateways.every((rule) => rule.kind === "gateway" && rule.source === null && rule.destination?.endsWith("/32") && rule.table === 254));
  assert.ok(gateways.every((rule) => rule.priority < current.rulePriorityBase));

  const sharedGateway = { ...current, id: "source_policy_shared", groups: [{ ...current.groups[0], sources: ["198.51.100.1/32"] }] };
  const managed = sourcePolicyManagedRules([current, sharedGateway]);
  assert.equal(managed.filter((rule) => rule.kind === "gateway" && rule.destination === "172.20.177.36/32").length, 1);
  const plan = sourcePolicyManualPlan(local, current, null, "create", "");
  assert.match(plan.applyScript, /to '172\.20\.177\.36\/32' table main/);
  assert.match(plan.applyScript, /from '162\.141\.136\.139\/32' table 200/);
});

test("keeps local gateway nodes on their normal NAT/main route", () => {
  const gatewayNode = { ...local, id: "ytix", igpAddress: "172.20.177.33" };
  const upstreamNode = { ...local, id: "upstream", igpAddress: "172.20.177.34" };
  const mapped = resource({
    nodeIds: [gatewayNode.id, upstreamNode.id],
    groups: [{
      id: "ytix_gateway",
      egressAddress: "172.20.177.33",
      sources: ["172.20.177.9/32"],
      kernelTable: 200,
      ruleSlot: 0,
    }],
  });
  assert.equal(sourcePolicyForNode(mapped, gatewayNode), null);
  assert.deepEqual(sourcePolicyManagedRulesForNode([mapped], gatewayNode), []);
  assert.equal(sourcePolicyManagedRulesForNode([mapped], upstreamNode).filter((rule) => rule.kind === "source").length, 1);
  const gatewayPlan = sourcePolicyManualPlan(gatewayNode, mapped, null, "create", "");
  assert.doesNotMatch(gatewayPlan.birdConfig, /protocol static bb_spe_/);
  assert.doesNotMatch(gatewayPlan.applyScript ?? "", /from '172\.20\.177\.9\/32'/);
});

test("scopes mixed source-policy groups per node", () => {
  const gatewayNode = { ...local, id: "ytix", igpAddress: "172.20.177.33" };
  const remoteNode = { ...local, id: "remote", igpAddress: "172.20.177.34" };
  const mapped = resource({
    nodeIds: [gatewayNode.id, remoteNode.id],
    groups: [
      { id: "local_gateway", egressAddress: "172.20.177.33", sources: ["172.20.177.9/32"], kernelTable: 200, ruleSlot: 0 },
      { id: "remote_gateway", egressAddress: "172.20.177.38", sources: ["82.47.33.189/32"], kernelTable: 201, ruleSlot: 1 },
    ],
  });
  const localScoped = sourcePolicyForNode(mapped, gatewayNode);
  assert.deepEqual(localScoped?.groups.map((group) => group.egressAddress), ["172.20.177.38"]);
  const rendered = renderBirdConfig(gatewayNode, [], [], [], [], [], [], [], [mapped], []);
  assert.doesNotMatch(rendered, /172\.20\.177\.33/);
  assert.match(rendered, /172\.20\.177\.38/);
  const localPlan = sourcePolicyManualPlan(gatewayNode, mapped, null, "create", renderSourcePolicyEgress(localScoped));
  assert.doesNotMatch(localPlan.birdConfig, /172\.20\.177\.33/);
  assert.match(localPlan.birdConfig, /172\.20\.177\.38/);
  assert.doesNotMatch(localPlan.applyScript ?? "", /172\.20\.177\.9/);
  assert.match(localPlan.applyScript ?? "", /82\.47\.33\.189/);
});

test("allows a legacy source CIDR that contains its configured gateway", () => {
  const state = inventory({ nodes: [local], sourcePolicies: [resource({
    groups: [{ id: "unsafe", egressAddress: "192.0.2.1", sources: ["192.0.2.0/24"], kernelTable: 200, ruleSlot: 0 }],
  })] });
  // The destination exception makes the forwarding path safe; the inventory
  // remains load-compatible so an existing SSH mapping can be upgraded first.
  assert.doesNotThrow(() => validateInventory(state));
});

test("creates Linux scripts and OpenWrt LuCI checklists without automated host changes", () => {
  const current = resource();
  const linuxPlan = sourcePolicyManualPlan(local, current, null, "create", "protocol static test { }");
  assert.equal(linuxPlan.platform, "linux");
  assert.match(linuxPlan.applyScript, /ip -4 rule add priority 10000 from '162\.141\.136\.139\/32' table 200/);
  assert.match(linuxPlan.applyScript, /请使用 root 身份执行此脚本/);
  assert.equal(linuxPlan.cleanupScript, null);
  assert.ok(linuxPlan.systemdUnit?.includes("ExecStart=/usr/local/lib/birdbox/source-policy-source_policy_public.sh apply"));
  assert.ok(linuxPlan.systemdUnit?.includes("WantedBy=multi-user.target"));
  assert.ok(linuxPlan.systemdInstallScript?.includes("systemctl daemon-reload"));
  assert.ok(linuxPlan.systemdInstallScript?.includes("BIRDBOX_SOURCE_POLICY_HELPER"));
  assert.equal(spawnSync("/bin/sh", ["-n"], { input: linuxPlan.systemdInstallScript, encoding: "utf8" }).status, 0);

  const openwrt = { ...remote, mainConfigPath: "/etc/bird.conf" };
  const openwrtPlan = sourcePolicyManualPlan(openwrt, { ...current, nodeIds: null }, null, "create", "");
  assert.equal(openwrtPlan.platform, "openwrt");
  assert.equal(openwrtPlan.applyScript, null);
  assert.equal(openwrtPlan.systemdUnit, null);
  assert.equal(openwrtPlan.systemdInstallScript, null);
  assert.equal(openwrtPlan.rules.length, 3);
  assert.match(openwrtPlan.instructions[0], /LuCI/);

  const deleted = sourcePolicyManualPlan(local, null, current, "delete", "");
  assert.equal(deleted.rules.length, 0);
  assert.match(deleted.cleanupScript, /ip -4 rule del priority 10000/);

  const disabled = { ...current, enabled: false };
  const disabledPlan = sourcePolicyManualPlan(local, disabled, disabled, "reconcile", "");
  assert.equal(disabledPlan.rules.length, 0);
  assert.equal(disabledPlan.cleanupScript, null);

  const disabledUpdatePlan = sourcePolicyManualPlan(local, disabled, current, "update", "");
  assert.equal(disabledUpdatePlan.rules.length, 0);
  assert.match(disabledUpdatePlan.cleanupScript, /ip -4 rule del priority 10000/);
});

test("marks Agent source-policy plans for automatic rule management", () => {
  const agent = { ...local, id: "agent", transport: "agent" };
  const mapped = { ...resource(), nodeIds: ["agent"] };
  const plan = sourcePolicyManualPlan(agent, mapped, null, "create", "protocol static test { }");
  assert.equal(plan.management, "agent");
  assert.equal(plan.upgradeRequired, false);
  assert.equal(plan.warning, null);
  assert.match(plan.instructions[0], /Agent/);
});

test("marks legacy SSH source-policy plans with an upgrade warning", () => {
  const plan = sourcePolicyManualPlan(remote, { ...resource(), nodeIds: [remote.id] }, null, "create", "");
  assert.equal(plan.management, "manual");
  assert.equal(plan.upgradeRequired, true);
  assert.match(plan.warning, /升级为 Agent/);
});

test("automatic priority allocation avoids the full width of custom blocks and preserves existing assignments", () => {
  const requested = { ...resource(), id: "auto_policy", rulePriorityBase: undefined };
  const first = prepareSourcePolicyEgress(requested, null, [], () => "unused");
  const custom = resource({ id: "custom_policy", rulePriorityBase: first.rulePriorityBase + 1 });
  const next = prepareSourcePolicyEgress(requested, null, [custom], () => "unused");
  assert.ok(Math.abs(next.rulePriorityBase - custom.rulePriorityBase) >= 1024);
  const edited = prepareSourcePolicyEgress({ label: "New name" }, next, [custom, next], () => "unused");
  assert.equal(edited.rulePriorityBase, next.rulePriorityBase);
  assert.deepEqual(edited.groups, next.groups);
  const ignored = prepareSourcePolicyEgress(requested, null, [{ ...custom, nodeIds: ["remote"] }], () => "unused");
  assert.equal(ignored.rulePriorityBase, first.rulePriorityBase);
});

test("source selector validation handles the IPv4 boundaries and adjacent intervals without reordering priorities", () => {
  const [gateway] = resource().groups;
  const sources = ["255.255.255.255/32", "0.0.0.0/1", "255.255.255.254/32", "128.0.0.0/2"];
  const policy = resource({ groups: [{ ...gateway, sources }] });
  const state = validateInventory(inventory({ sourcePolicies: [policy] }));
  assert.deepEqual(sourcePolicyRules(state.sourcePolicies[0]).map((rule) => rule.source), sources);
  for (const prefix of ["0.0.0.0/0", "255.255.255.254/31", "127.255.255.255/32"]) {
    assert.throws(() => normalizeSourcePolicyEgress(resource({
      groups: [{ ...gateway, sources: [...sources, prefix] }],
    })), /不能重叠/);
  }
});

test("allocation finds a complete unaligned priority block without shifting existing custom priorities", () => {
  const previous = Array.from({ length: 11 }, (_, i) =>
    resource({ id: `prior_${i}`, rulePriorityBase: 10512 + 2048 * i }));
  const requested = { ...resource(), id: "unaligned", rulePriorityBase: undefined };
  const created = prepareSourcePolicyEgress(requested, null, previous, () => "unused");
  assert.equal(created.rulePriorityBase, 11536);
  assert.ok(previous.every((item) => Math.abs(created.rulePriorityBase - item.rulePriorityBase) >= 1024));
  const full = Array.from({ length: 22 }, (_, i) =>
    resource({ id: `full_${i}`, rulePriorityBase: 10000 + 1024 * i }));
  assert.throws(() => prepareSourcePolicyEgress(requested, null, full, () => "unused"), /优先级空间已耗尽/);
});

test("gateway overlap diagnostics preserve inventory order and include both IPv4 boundaries", () => {
  const groups = [
    { id: "high", egressAddress: "255.255.255.255", sources: ["0.0.0.0/0"] },
    { id: "low", egressAddress: "0.0.0.0", sources: ["255.255.255.255/32"] },
    { id: "mid", egressAddress: "128.0.0.0", sources: ["0.0.0.0/1"] },
  ];
  const conflicts = sourcePolicyGatewayConflicts([resource({ groups })]);
  assert.deepEqual(conflicts.map((item) => [item.gatewayGroupId, item.sourceGroupId]), [
    ["high", "high"], ["high", "low"], ["low", "high"], ["low", "mid"], ["mid", "high"],
  ]);
});

test("manual policy units own one source set while a shared gateway lives until its last dependent leaves", () => {
  const a = resource({ id: "policy_a", groups: [resource().groups[0]] });
  const b = resource({ id: "policy_b", rulePriorityBase: 12000,
    groups: [{ ...a.groups[0], sources: ["198.51.100.100/32"], kernelTable: 333 }] });
  const all = sourcePolicyManagedRules([a, b]);
  const first = sourcePolicyManualPlan(local, a, null, "create", "", all);
  const second = sourcePolicyManualPlan(local, b, null, "create", "", all);
  for (const plan of [first, second]) {
    assert.match(plan.systemdUnit, /Requires=birdbox-source-gateway-172_20_177_36\.service/);
    assert.match(plan.systemdInstallScript, /StopWhenUnneeded=yes/);
    assert.equal(plan.managedRules.filter(rule => rule.kind === "gateway").length, 1);
    assert.doesNotMatch(plan.applyScript, /rule del .*to '172\.20\.177\.36/);
  }
  assert.doesNotMatch(first.systemdInstallScript + first.applyScript, /198\.51\.100\.100/);
  assert.doesNotMatch(second.systemdInstallScript + second.applyScript, /162\.141\.136\.139/);
  const removed = sourcePolicyManualPlan(local, null, a, "delete", "", sourcePolicyManagedRules([b]));
  assert.equal(removed.applyScript, null);
  assert.equal(removed.systemdUnit, null);
  assert.match(removed.systemdInstallScript, /systemctl disable .*birdbox-source-policy-policy_a\.service/);
  assert.doesNotMatch(removed.cleanupScript + removed.systemdInstallScript, /172\.20\.177\.36|198\.51\.100\.100/);
  assert.ok(removed.removeManagedRules.every(rule => rule.kind === "source"));
  const last = sourcePolicyManualPlan(local, null, b, "delete", "", []);
  assert.match(last.systemdInstallScript, /birdbox-source-gateway-172_20_177_36\.service/);
  assert.match(last.cleanupScript, /rule del .*to '172\.20\.177\.36\/32'/);
  for (const plan of [first, second, removed, last]) {
    for (const script of [plan.applyScript, plan.cleanupScript, plan.systemdInstallScript].filter(Boolean)) {
      assert.equal(spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" }).status, 0);
    }
  }
});

test("old source mapping aliases override stored projections while retaining assigned IDs, tables and slots", () => {
  const [group] = resource().groups;
  const previous = resource({ groups: [group] });
  const updated = prepareSourcePolicyEgress({
    name: "Legacy", nodeId: "remote",
    mappings: [{ gateway: group.egressAddress, sourcePrefixes: ["203.0.113.0/24"] }],
  }, previous, [previous], () => "unexpected");
  assert.equal(updated.label, "Legacy");
  assert.deepEqual(updated.nodeIds, ["remote"]);
  assert.deepEqual(updated.groups, [{ ...group, sources: ["203.0.113.0/24"] }]);
  const modern = prepareSourcePolicyEgress({ ...updated, mappings: [], nodeId: "local" }, previous, [previous], () => "unexpected");
  assert.deepEqual(modern, updated);
});

test("source-policy admission counts distinct gateways and excludes groups local to the Agent at the 4096 rule limit", () => {
  const agent = { ...local, transport: "agent" };
  const policies = Array.from({ length: 4 }, (_, index) => resource({
    id: "policy_" + index, rulePriorityBase: 10000 + index * 1024,
    groups: Array.from({ length: 16 }, (_, slot) => ({
      id: "g_" + slot, egressAddress: "172.20.0." + (slot + 1), kernelTable: 400 + index * 16 + slot, ruleSlot: slot,
      sources: Array.from({ length: slot === 0 ? 60 : 64 }, (_, i) => `10.${index}.${slot}.${i}/32`),
    })),
  }));
  const input = { nodes: [agent], sourcePolicies: policies };
  assert.equal(sourcePolicyManagedRulesForNode(policies, agent).length, 4096);
  assert.doesNotThrow(() => validateInventory(input));
  policies[0].groups[0].sources.push("10.0.0.60/32");
  assert.doesNotThrow(() => validateInventory(input), "legacy inventories remain readable for remediation");
  const bound = node => assertAgentRuleBudget(node, sourcePolicyManagedRulesForNode(policies, node).length);
  assert.throws(() => bound(agent), /4096/);
  assert.doesNotThrow(() => bound(local));
  assert.doesNotThrow(() => bound({ ...agent, igpAddress: "172.20.0.1" }));
  assert.doesNotThrow(() => validateInventory({ ...input, nodes: [{ ...agent, igpAddress: "172.20.0.1" }] }));
  policies[3].enabled = false;
  assert.doesNotThrow(() => validateInventory(input));
});
