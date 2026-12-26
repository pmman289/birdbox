import assert from "node:assert/strict";
import test from "node:test";
import { checkAgentCreation, peerDeploymentImpact } from "../apps/web/src/resources/node-editor-review.ts";

const submitted = {
  id: "agent_one", name: "Edge", transport: "agent", sshIdentity: "managed", routerId: "192.0.2.1",
  igpAddress: null, listenPort: 179, deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf",
  generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl",
};
const attempt = { id: submitted.id, submitted, revision: 11 };
const saved = { ...submitted, kind: "managed-node", sshIdentity: "default" };
const snapshot = (nodes, inventoryRevision = 12) => ({ inventory: { nodes }, inventoryRevision });

test("lost Agent create is confirmed only by the reserved ID in a newer inventory", () => {
  assert.equal(checkAgentCreation(attempt, snapshot([saved])), "confirmed");
  for (const revision of [11, 10, null, NaN, 11.5, "12"]) {
    assert.equal(checkAgentCreation(attempt, snapshot([saved], revision)), "unconfirmed");
  }
  assert.equal(checkAgentCreation(attempt, snapshot([{ ...saved, id: "other" }])), "missing");
  assert.equal(checkAgentCreation(attempt, snapshot([])), "missing");
  assert.equal(checkAgentCreation(attempt, snapshot([saved, saved])), "different");
});

test("a matching ID on the wrong transport or with changed connection fields cannot confirm the Agent", () => {
  for (const change of [
    { transport: "ssh" }, { transport: "local" }, { deploymentMode: "legacy" }, { name: "Other" },
    { listenPort: 180 }, { routerId: "192.0.2.2" }, { igpAddress: "2001:db8::1" },
    { mainConfigPath: "/other.conf" }, { generatedConfigPath: "/other.conf" }, { socketPath: "/other.ctl" },
  ]) {
    assert.equal(checkAgentCreation(attempt, snapshot([{ ...saved, ...change }])), "different", JSON.stringify(change));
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
