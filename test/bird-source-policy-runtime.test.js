import assert from "node:assert/strict";
import test from "node:test";
import { normalizeNode } from "../src/bird-normalize-common.js";
import { gatewayPriority, normalizeSourcePolicyEgress } from "../src/bird-source-policy.js";
import { inspectSourcePolicyRuntime } from "../src/bird-source-policy-runtime.js";
import { configureAgentBroker, withNodeConnections } from "../src/node-executor.js";
import { nodeProcess } from "../src/node-process.js";

const egressAddress = "192.0.2.17";
const gateway = { priority: gatewayPriority(egressAddress), dst: egressAddress, table: "main" };
const source = { priority: 10000, src: "198.51.100.0/24", table: 200 };
const installedGateway = { priority: gateway.priority, destination: "192.0.2.17/32", table: 254 };
const installedSource = { priority: 10000, source: source.src, table: 200 };

function mapping(sources = [source.src], other = false) {
  return normalizeSourcePolicyEgress({
    id: other ? "other" : "first", label: "Egress", rulePriorityBase: other ? 12000 : 10000,
    groups: [{ egressAddress, sources, kernelTable: other ? 201 : 200 }],
  });
}

test.beforeEach(t => {
  const denied = t.mock.method(nodeProcess, "run", async () => assert.fail("unexpected default process adapter"));
  t.after(() => assert.equal(denied.mock.callCount(), 0));
});

async function inspect(transport, rules, resource = mapping(), siblings = []) {
  const node = normalizeNode({ id: "lab", name: "Lab", transport, routerId: "192.0.2.1", sshHost: "lab.example" });
  const calls = [];
  const result = await withNodeConnections(() => {
    if (transport === "agent") configureAgentBroker({
      async dispatch(_node, method) {
        calls.push(method);
        return { ok: true, stdout: method === "network.ip_rules.inspect"
          ? JSON.stringify({ rules, rawRules: [], tables: [], persistence: { state: "ready", error: null } }) : "" };
      },
    });
    return inspectSourcePolicyRuntime({ nodes: [node], sourcePolicies: [resource, ...siblings] }, resource);
  }, async (program, args) => {
    calls.push(program);
    return { stdout: args.at(-1).endsWith("ip -j -4 rule show") ? JSON.stringify(rules) : "[]", stderr: "" };
  });
  if (transport === "agent") assert.ok(calls.includes("network.ip_rules.inspect"));
  else assert.deepEqual([...new Set(calls)], [transport === "ssh" ? "ssh" : "bash"]);
  const snapshot = result.nodes[0].rules;
  assert.equal(snapshot.error, null);
  return snapshot;
}

for (const transport of ["local", "ssh"]) {
  test(`${transport} recognizes split iproute2 prefixes, normalizes host bits and accepts matching inline lengths`, async () => {
    const rules = [
      { ...gateway, src: "all", srclen: 0, dstlen: 32, protocol: "static" },
      { ...source, src: "198.51.100.79", srclen: 24, dst: "all", dstlen: 0, table: "200" },
      { ...source, priority: 10001, src: "203.0.113.7/32", srclen: 32 },
      { ...source, priority: 10002, src: "203.0.113.8" },
    ];
    const snapshot = await inspect(transport, rules, mapping([source.src, "203.0.113.7/32", "203.0.113.8/32"]));
    assert.equal(snapshot.expected, 4);
    assert.equal(snapshot.installed, 4);
    assert.deepEqual(snapshot.missing, []);
    assert.deepEqual(snapshot.unexpected, []);
    assert.deepEqual(JSON.parse(snapshot.raw), rules);
  });
}

test("an explicit /0, all and omitted selectors keep their source or gateway meaning by lookup table", async () => {
  for (const raw of [{ src: "0.0.0.0", srclen: 0 }, { src: "all", srclen: 0 }, { src: "0.0.0.0/0" }, {}]) {
    const snapshot = await inspect("ssh", [
      { ...gateway, dst: "0.0.0.0/0", dstlen: 0, table: "254" },
      { ...gateway, dst: "203.0.113.99", dstlen: 24 },
      { priority: 10000, table: 200, ...raw },
    ], mapping(["0.0.0.0/0"]));
    assert.equal(snapshot.installed, 1);
    assert.deepEqual(snapshot.missing.map(r => r.kind), ["gateway"]);
    assert.deepEqual(snapshot.unexpected, [
      { ...installedGateway, destination: "0.0.0.0/0" },
      { ...installedGateway, destination: "203.0.113.0/24" },
    ]);
  }
});

test("conflicting lengths, extra selectors and invalid iproute2 data do not satisfy a managed rule", async () => {
  const invalid = [
    { ...gateway, dst: "192.0.2.17/32", dstlen: 24 },
    { ...gateway, src: "all", srclen: 1 },
    { ...gateway, srclen: 32 },
    { ...gateway, src: false },
    { ...gateway, dstlen: null },
    { ...gateway, dstlen: "32" },
    { ...gateway, dstlen: 33 },
    { ...gateway, iif: "eth0" },
    { ...source, srclen: -1 },
    { ...source, srclen: 32 },
    { ...source, dst: "all", dstlen: 8 },
    { ...source, dst: "192.0.2.17" },
    { ...source, src: "::/0" },
    { ...source, table: "0xc8" },
    { ...source, table: 254 },
    { ...source, table: 255 },
    { ...source, fwmark: "0x4" },
  ];
  const snapshot = await inspect("local", [...invalid, { ...source, priority: "10000" }, { ...source, priority: 1 }]);
  assert.equal(snapshot.installed, 0);
  assert.equal(snapshot.missing.length, 2);
  assert.deepEqual(snapshot.unexpected, []);
  assert.deepEqual(JSON.parse(snapshot.raw), invalid);
});

for (const transport of ["ssh", "agent"]) {
  test(`${transport} expects only one shared gateway and reports every excess source or gateway copy`, async () => {
    const other = mapping(["203.0.113.0/24"], true);
    const [g, s] = transport === "agent" ? [installedGateway, installedSource] : [gateway, source];
    const once = await inspect(transport, [g, s], mapping(), [other]);
    assert.equal(once.installed, 2);
    assert.deepEqual(once.unexpected, []);
    const duplicate = transport === "agent" ? s : { ...source, src: "198.51.100.10", srclen: 24 };
    const snapshot = await inspect(transport, [g, s, g, duplicate, s], mapping(), [other]);
    assert.equal(snapshot.installed, 2);
    assert.deepEqual(snapshot.missing, []);
    assert.deepEqual(snapshot.unexpected, [installedGateway, installedSource, installedSource]);
    const disabled = await inspect(transport, [g, g, s, s], { ...mapping(), enabled: false }, [other]);
    assert.equal(disabled.installed, 0);
    assert.deepEqual(disabled.unexpected, [installedGateway, installedSource, installedSource]);
  });
}
