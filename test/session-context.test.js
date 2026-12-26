import assert from "node:assert/strict";
import test from "node:test";
import { nextTick, reactive, ref } from "vue";
import { useDashboardStore } from "../apps/web/src/dashboard/dashboard-store.ts";
import { useChannelNextHop } from "../apps/web/src/sessions/channel-next-hop.ts";
import { matchesEditorContext, peerDescription, sessionSource } from "../apps/web/src/sessions/session-context.ts";
import { defaultBgpOptions, defaultChannel } from "../apps/web/src/sessions/session-draft.ts";
import { useSessionStore } from "../apps/web/src/sessions/session-store.ts";
import { setupResourceApi } from "./helpers/resource-api.js";

const peer = { id: "edge", nodeId: "one", name: "External", asn: 64513, address: "2001:db8::2", port: 179 };
const session = {
  id: "saved", sessionType: "ebgp", nodeId: "one", peerId: "edge", localPort: 179, localAsn: 64512,
  protocolName: "bgp_edge", localAddress: null, enabled: true, bgp: defaultBgpOptions(),
  channels: { ipv4: defaultChannel(), ipv6: defaultChannel() },
};

function display(saved, remote = peer, revision = 3) {
  const node = { id: "one", listenPort: 179 };
  return {
    inventoryRevision: revision, node, selectedPeer: { ...remote, session: saved, protocol: null },
    inventory: {
      nodes: [node], peers: [remote], sessions: saved ? [saved] : [],
      defines: [], functions: [], filters: [], rpki: [], staticProtocols: [],
    },
  };
}

for (const original of [session, null]) {
  const kind = original ? "existing" : "new";
  test(kind + " eBGP review requires the displayed revision, peer, node and saved session", () => {
    const source = sessionSource(display(original));
    const context = { peer, session: original, inventoryRevision: 3 };
    assert.equal(matchesEditorContext(source, context), true);
    assert.equal(matchesEditorContext(source, { ...context, peer: undefined }), true, "compatible old controller");
    for (const patch of [{ address: "2001:db8::4" }, { port: 1179 }, { asn: 64599 }, { name: "Alternate" },
      { id: "different" }, { nodeId: "two" }, { managedBy: { kind: "ibgp-domain" } }]) {
      assert.equal(matchesEditorContext(source, { ...context, peer: { ...peer, ...patch } }), false);
    }
    for (const inventoryRevision of [2, 4, null, undefined]) {
      assert.equal(matchesEditorContext(source, { ...context, inventoryRevision }), false);
      assert.equal(matchesEditorContext(source, { ...context, inventoryRevision, peer: undefined }), false);
    }
    assert.equal(matchesEditorContext(source, { ...context, session: { ...session, enabled: false } }), false);
    assert.equal(matchesEditorContext(source, { ...context, peer: null }), false);
  });

  test(kind + " IPv6 peer opens clean, preserves its baseline on refresh and rebases only on request", async t => {
    const { dashboard } = useDashboardStore();
    const editor = useSessionStore();
    t.after(() => { dashboard.value = null; });
    dashboard.value = display(original);
    const channel = ref(editor.draft.value.channels.ipv4);
    const hop = useChannelNextHop(channel, { peer, family: "ipv4" });
    assert.equal(hop.automatic.value, true);
    assert.equal(hop.enabled.value, true);
    await nextTick();
    assert.equal(channel.value.extendedNextHop, false);
    assert.equal(editor.dirty.value, false);
    assert.equal(editor.remoteChanged.value, false);
    assert.equal(peerDescription(editor.savedSource.value.peer), "[2001:db8::2]:179 · AS64513");

    const live = display(original);
    live.selectedPeer.protocol = { established: true };
    dashboard.value = live;
    assert.equal(editor.remoteChanged.value, false);
    dashboard.value = display(original, peer, 4);
    assert.equal(editor.remoteChanged.value, true, "a policy-only revision must invalidate a clean review");
    assert.equal(editor.sessionPayload(), null);
    editor.draft.value.localAsn = 64520;
    const replacement = { ...peer, address: "192.0.2.20", asn: 64599, port: 1179 };
    dashboard.value = display(original, replacement, 4);
    assert.equal(editor.savedSource.value.peer.address, peer.address);
    assert.equal(editor.remoteChanged.value, true);
    assert.equal(editor.sessionPayload(), null);
    editor.rebaseDraft();
    assert.equal(editor.remoteChanged.value, false);
    assert.equal(editor.dirty.value, true);
    assert.equal(editor.sessionPayload().localAsn, 64520);
    assert.equal(editor.sessionPayload().channels.ipv4.extendedNextHop, false);
    assert.equal(peerDescription(editor.savedSource.value.peer), "192.0.2.20:1179 · AS64599");
    dashboard.value = display(original, peer, 4);
    assert.equal(editor.remoteChanged.value, true, "a partial dashboard refresh must not bypass the binding");
    editor.resetDraft();
    assert.equal(editor.dirty.value, false);
    assert.equal(editor.draft.value.localAsn, original?.localAsn ?? null);
  });
}

test("shared iBGP/eBGP channel controls derive automatic negotiation without rewriting the saved option", () => {
  const channel = ref(defaultChannel());
  const target = reactive({ peer, family: "ipv4" });
  const hop = useChannelNextHop(channel, target);
  const original = JSON.stringify(channel.value);
  assert.equal(hop.enabled.value, true);
  hop.enabled.value = false;
  assert.equal(hop.enabled.value, true);
  target.family = "ipv6";
  assert.equal(hop.enabled.value, false);
  target.family = "ipv4";
  target.peer = { ...peer, address: "192.0.2.2" };
  assert.equal(hop.enabled.value, false);
  assert.equal(JSON.stringify(channel.value), original);
  hop.enabled.value = true;
  assert.equal(channel.value.extendedNextHop, true);
  hop.enabled.value = false;
  target.peer = peer;
  hop.required.value = true;
  assert.equal(channel.value.extendedNextHop, true);
  assert.equal(channel.value.requireExtendedNextHop, true);
});

test("eBGP context reads the endpoint and empty session together, rejecting a stale preview before node I/O", async t => {
  const h = await setupResourceApi(t);
  const created = (await h.service.createPeer("one", { name: "Edge", address: "192.0.2.2", asn: 64513 })).payload.peer;
  const context = async () => (await h.request("GET", "/api/sessions/editor-context?nodeId=one&peerId=" + created.id)).json();
  const before = await context();
  assert.deepEqual(before.peer, created);
  assert.equal(before.session, null);
  await h.store.mutate(value => { Object.assign(value.peers[0], { address: "192.0.2.20", asn: 64599 }); });
  h.calls.length = 0;
  const latest = await context();
  assert.equal(latest.inventoryRevision, before.inventoryRevision + 1);
  assert.equal(latest.session, null);
  assert.equal(latest.peer.address, "192.0.2.20");
  assert.equal(latest.peer.asn, 64599);
  const stale = await h.request("POST", "/api/sessions/preview", {
    nodeId: "one", peerId: created.id, protocolName: "external", localAsn: 64512, localPort: 179,
    inventoryRevision: before.inventoryRevision,
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, "STATE_CONFLICT");
  assert.deepEqual(h.calls, []);
});
