import assert from "node:assert/strict";
import test from "node:test";
import { checkAgentTarget, nodeRuleChanges, peerDeploymentImpact, promotionTarget } from "../apps/web/src/resources/node-editor-review.ts";

const submitted = {
  id: "agent_one", name: "Edge", transport: "agent", sshIdentity: "managed", routerId: "192.0.2.1",
  igpAddress: null, listenPort: 179, deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf",
  generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl",
};
const attempt = { id: submitted.id, submitted, revision: 11, operation: "create" };
const saved = { ...submitted, kind: "managed-node", sshIdentity: "default" };
const snapshot = (nodes, inventoryRevision = 12) => ({ inventory: { nodes }, inventoryRevision });

test("lost Agent create is confirmed only by the reserved ID in a newer inventory", () => {
  assert.equal(checkAgentTarget(attempt, snapshot([saved])), "confirmed");
  for (const revision of [11, 10, null, NaN, 11.5, "12"]) {
    assert.equal(checkAgentTarget(attempt, snapshot([saved], revision)), "unconfirmed");
  }
  assert.equal(checkAgentTarget(attempt, snapshot([{ ...saved, id: "other" }])), "missing");
  assert.equal(checkAgentTarget(attempt, snapshot([])), "missing");
  assert.equal(checkAgentTarget(attempt, snapshot([saved, saved])), "different");
});

test("a matching ID on the wrong transport or with changed connection fields cannot confirm the Agent", () => {
  for (const change of [
    { transport: "ssh" }, { transport: "local" }, { deploymentMode: "legacy" }, { name: "Other" },
    { listenPort: 180 }, { routerId: "192.0.2.2" }, { igpAddress: "2001:db8::1" },
    { mainConfigPath: "/other.conf" }, { generatedConfigPath: "/other.conf" }, { socketPath: "/other.ctl" },
  ]) {
    assert.equal(checkAgentTarget(attempt, snapshot([{ ...saved, ...change }])), "different", JSON.stringify(change));
  }
});

test("promotion requires a matching Agent in a newer inventory and distinguishes an unchanged SSH node", () => {
  const ssh = { ...saved, transport: "ssh", sshUser: "operator", sshIdentity: "managed" };
  const target = promotionTarget(ssh, 11);
  assert.equal(checkAgentTarget(target, snapshot([ssh], 11)), "ssh");
  assert.equal(checkAgentTarget(target, snapshot([saved], 11)), "unconfirmed");
  assert.equal(checkAgentTarget(target, snapshot([ssh], 10)), "unconfirmed");
  assert.equal(checkAgentTarget(target, snapshot([{ ...saved, id: "other" }])), "missing");
  assert.equal(checkAgentTarget(target, snapshot([{ ...saved, generatedConfigPath: "/wrong.conf" }])), "different");
  assert.equal(checkAgentTarget(target, snapshot([saved, ssh])), "different");
  assert.equal(checkAgentTarget(target, snapshot([saved])), "confirmed");
  assert.equal(ssh.transport, "ssh");
});

test("legacy promotion tracks the old running file, prepared Include and original socket", () => {
  const legacy = { ...saved, transport: "ssh", deploymentMode: "legacy", generatedConfigPath: "/runtime/bird.conf" };
  const target = promotionTarget(legacy, 11);
  const migrated = { ...saved, mainConfigPath: "/runtime/bird.conf", generatedConfigPath: "/runtime/bird.conf.agent.conf" };
  assert.equal(checkAgentTarget(target, snapshot([migrated])), "confirmed");
  assert.equal(checkAgentTarget(target, snapshot([{ ...migrated, mainConfigPath: legacy.mainConfigPath }])), "different");
  assert.equal(checkAgentTarget(target, snapshot([{ ...migrated, socketPath: "/run/new.ctl" }])), "different");
  assert.equal(checkAgentTarget(target, snapshot([saved])), "different");
});

test("SSH rule review retains the old endpoint and distinguishes path changes from name edits", () => {
  const ssh = { ...saved, transport: "ssh", sshHost: "192.0.2.9", sshPort: 22 };
  assert.deepEqual(nodeRuleChanges(ssh, { ...ssh, name: "New name" }, []), []);
  const [move] = nodeRuleChanges(ssh, { ...ssh, sshHost: "2001:db8::9", sshPort: 2222 }, []);
  assert.match(move, /192\.0\.2\.9:22 → \[2001:db8::9\]:2222/);
  assert.match(nodeRuleChanges(ssh, { ...ssh, sshPort: 2222 }, [])[0], /192\.0\.2\.9:2222/);
  for (const field of ["mainConfigPath", "generatedConfigPath", "socketPath"]) {
    assert.match(nodeRuleChanges(ssh, { ...ssh, [field]: "/new" }, [])[0], /运行实例/);
    assert.deepEqual(nodeRuleChanges(saved, { ...saved, [field]: "/new" }, []), []);
  }
});

test("local and SSH rule review counts changed gateway exclusions once per enabled mapping", () => {
  const policies = [
    { enabled: true, groups: [{ egressAddress: "192.0.2.10" }, { egressAddress: "192.0.2.11" }] },
    { enabled: false, groups: [{ egressAddress: "192.0.2.11" }] },
    { enabled: true, groups: [{ egressAddress: "192.0.2.12" }] },
  ];
  for (const transport of ["ssh", "local"]) {
    const node = { ...saved, transport, igpAddress: "192.0.2.10" };
    const next = { ...node, igpAddress: "192.0.2.11" };
    assert.match(nodeRuleChanges(node, next, policies)[0], /1 个映射的本机出口/);
    assert.match(nodeRuleChanges(node, { ...node, igpAddress: null }, policies)[0], /192\.0\.2\.10 → 未设置/);
    assert.match(nodeRuleChanges(node, { ...node, igpAddress: "192.0.2.12" }, policies)[0], /2 个映射的本机出口/);
    assert.deepEqual(nodeRuleChanges(node, node, policies), []);
    assert.deepEqual(nodeRuleChanges({ ...node, igpAddress: "192.0.2.13" }, { ...node, igpAddress: "" }, policies), []);
    assert.deepEqual(nodeRuleChanges(node, next, policies.slice(1)), []);
  }
});

const peer = { id: "neighbor", nodeId: saved.id, name: "External", address: "192.0.2.22", asn: 64522, port: 179 };
const session = { nodeId: saved.id, peerId: peer.id, enabled: true, protocolName: "bgp_external" };
const inventory = { nodes: [saved], sessions: [session] };

test("each endpoint field prompts for the affected session and freezes old and new values", () => {
  for (const change of [{ address: "2001:db8::22" }, { asn: 64523 }, { port: 1179 }]) {
    const draft = { ...peer, ...change };
    const impact = peerDeploymentImpact(inventory, peer, draft);
    draft.port = 65535;
    const before = { address: peer.address, asn: peer.asn, port: peer.port };
    assert.deepEqual(impact, {
      nodeId: saved.id, nodeName: saved.name, peerId: peer.id, peerName: peer.name,
      protocolName: session.protocolName, enabled: true, before, after: { ...before, ...change },
    });
  }
});

test("Peer confirmation is scoped to its own session, including a disabled session", () => {
  assert.equal(peerDeploymentImpact(inventory, peer, { ...peer, name: "Renamed" }), null);
  const draft = { ...peer, port: 1179 };
  for (const sessions of [[], [{ ...session, peerId: "other" }], [{ ...session, nodeId: "other" }]]) {
    assert.equal(peerDeploymentImpact({ ...inventory, sessions }, peer, draft), null);
  }
  const disabled = { ...inventory, sessions: [{ ...session, enabled: false }] };
  assert.equal(peerDeploymentImpact(disabled, peer, draft).enabled, false);
});
