import test from "node:test";
import assert from "node:assert/strict";
import { reactive } from "vue";

import {
  createSessionDraft,
  defaultChannel,
  defaultProtocolName,
  toSessionMutationRequest,
} from "../apps/web/src/sessions/session-draft.ts";

function inventory() {
  return {
    version: 20,
    nodes: [{ id: "node", kind: "managed-node", name: "Node", transport: "local", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "default", deploymentMode: "legacy", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/tmp/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "192.0.2.1", listenPort: 179 }],
    peers: [{ id: "peer", nodeId: "node", name: "香港 Peer", address: "2001:db8::2", asn: 64513, port: 179 }],
    defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], sessions: [],
  };
}

test("creates a new session draft with stable defaults and a unique BIRD name", () => {
  const value = inventory();
  value.sessions.push({ protocolName: "bgp_xiang_gang_peer" });
  assert.equal(defaultProtocolName(value, value.peers[0]), "bgp_xiang_gang_peer_2");
  const dashboard = { inventory: value, node: value.nodes[0], selectedPeer: value.peers[0] };
  const draft = createSessionDraft(dashboard);
  assert.equal(draft.localAddress, null);
  assert.equal(draft.localPort, 179);
  assert.equal(draft.localAsn, null);
  assert.equal(draft.channels.ipv4.importPolicy.mode, "combined");
  assert.deepEqual(draft.channels.ipv4.importPolicy.steps, [{ type: "form" }]);
});

test("defaults a new eBGP session to the node IGP address", () => {
  const value = inventory();
  value.nodes[0].igpAddress = "10.0.0.1";
  const draft = createSessionDraft({ inventory: value, node: value.nodes[0], selectedPeer: value.peers[0] });
  assert.equal(draft.localAddress, "10.0.0.1");
});

test("clones an existing session without mutating the dashboard snapshot", () => {
  const value = inventory();
  const session = {
    id: "session", nodeId: "node", peerId: "peer", protocolName: "bgp_existing",
    localAddress: null, localAsn: 64512, localPort: 179, enabled: true,
    bgp: { connectionMode: "direct" }, channels: { ipv4: defaultChannel(), ipv6: defaultChannel() },
  };
  const peer = { ...value.peers[0], session };
  const draft = createSessionDraft({ inventory: value, node: value.nodes[0], selectedPeer: peer });
  draft.channels.ipv4.enabled = false;
  assert.equal(session.channels.ipv4.enabled, true);
});

test("forces Extended Next Hop for IPv4 over an IPv6 neighbor", () => {
  const value = inventory();
  const dashboard = { inventory: value, node: value.nodes[0], selectedPeer: value.peers[0] };
  const draft = createSessionDraft(dashboard);
  draft.localAsn = 64512;
  draft.channels.ipv4.extendedNextHop = false;
  const payload = toSessionMutationRequest(draft, value.peers[0]);
  assert.equal(payload.channels.ipv4.extendedNextHop, true);
  assert.equal(payload.channels.ipv6.extendedNextHop, false);

  const ipv4Peer = { ...value.peers[0], address: "192.0.2.2" };
  const ipv4TransportPayload = toSessionMutationRequest(draft, ipv4Peer);
  assert.equal(ipv4TransportPayload.channels.ipv6.extendedNextHop, false);
});

test("creates a plain mutation payload from deeply reactive policy arrays", () => {
  const value = inventory();
  const dashboard = { inventory: value, node: value.nodes[0], selectedPeer: value.peers[0] };
  const draft = reactive(createSessionDraft(dashboard));
  draft.localAsn = 64512;
  draft.channels.ipv4.importPolicy.steps = reactive([
    { type: "function", functionId: "function_test", action: "execute" },
    { type: "form" },
  ]);

  const payload = toSessionMutationRequest(draft, value.peers[0]);
  assert.deepEqual(payload.channels.ipv4.importPolicy.steps, [
    { type: "function", functionId: "function_test", action: "execute" },
    { type: "form" },
  ]);
  assert.doesNotThrow(() => structuredClone(payload));
});

test("port-only edits keep legacy short policies and do not warn about exports", async () => {
  const { sessionChanges } = await import("../apps/web/src/sessions/session-changes.ts");
  const value = inventory();
  const peer = { ...value.peers[0], address: "192.0.2.3" };
  const dashboard = { inventory: value, node: value.nodes[0], selectedPeer: peer };
  const session = { ...createSessionDraft(dashboard), localAsn: 64512, id: "existing" };
  session.channels.ipv4.importPolicy = { ...session.channels.ipv4.importPolicy, mode: "form", steps: [] };
  peer.session = session;
  const draft = createSessionDraft(dashboard);
  draft.localPort = 2179;
  const next = toSessionMutationRequest(draft, peer, session);
  assert.equal(next.channels.ipv4.importPolicy.mode, "form");
  const changes = sessionChanges(session, next, value);
  assert.deepEqual(changes.rows, [{ field: "本地端口", previous: "179", next: "2179" }]);
  assert.deepEqual(changes.broader, []);
  assert.deepEqual(changes.checkScope, []);
  next.channels.ipv6.exportPolicy.formAction = "cidr";
  next.channels.ipv6.exportDefineId = "branch6";
  assert.deepEqual(sessionChanges(session, next, value).checkScope, ["IPv6"]);
  next.channels.ipv6.exportPolicy.formAction = "all";
  next.channels.ipv6.exportDefineId = null;
  assert.deepEqual(sessionChanges(session, next, value).broader, ["IPv6"]);
  const restricted = structuredClone(next);
  restricted.channels.ipv6.exportPolicy = {
    ...next.channels.ipv6.exportPolicy, mode: "combined",
    steps: [{ type: "function", functionId: "deny_invalid", action: "reject" }, { type: "form" }],
  };
  const removed = sessionChanges(restricted, next, value);
  assert.deepEqual(removed.broader, ["IPv6"]);
  assert.match(removed.rows[0].previous, /1. deny_invalid \/ 拒绝，2. 发布全部/);
  next.enabled = false;
  assert.deepEqual(sessionChanges(session, next, value).broader, []);
});
