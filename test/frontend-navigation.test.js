import assert from "node:assert/strict";
import test from "node:test";
import { findDestinations, jumpItems } from "../apps/web/src/app/navigation.ts";
import { protocolPresentation, routeCount } from "../apps/web/src/dashboard/presentation.ts";

test("quick jump finds visible peers by protocol and node without indexing credentials or iBGP", () => {
  const items = jumpItems({
    nodes: [{ id: "a", name: "East", routerId: "192.0.2.1", password: "private-value" }],
    peers: [
      { id: "p", name: "Transit", nodeId: "a", asn: 64512, address: "192.0.2.2" },
      { id: "internal", name: "Reflector", nodeId: "a", managedBy: { kind: "ibgp-domain" } },
      { id: "other", name: "Internal peer", nodeId: "a" },
    ],
    sessions: [
      { peerId: "p", protocolName: "edge_east", sessionType: "ebgp" },
      { peerId: "other", sessionType: "ibgp" },
    ],
  });
  assert.deepEqual(findDestinations(items, "  AS64512 EAST  edge_east ").map(x => x.target), [
    { kind: "session", nodeId: "a", peerId: "p" },
  ]);
  assert.equal(findDestinations(items, "192.0.2.1")[0].target.peerId, null);
  assert.deepEqual(findDestinations(jumpItems(), "受管节点")[0].target, { kind: "resource", id: "nodes" });
  for (const query of ["Reflector", "Internal peer", "private-value"]) {
    assert.deepEqual(findDestinations(items, query), []);
  }
});

test("unavailable counters stay distinct from zero and a dual-stack peer never repeats an aggregate", () => {
  const peer = {
    session: { channels: { ipv4: { enabled: true }, ipv6: { enabled: true } } },
    protocol: { imported: 8, exported: 12, channels: { ipv4: { imported: 0 } } },
  };
  assert.equal(routeCount(peer, "ipv4", "imported"), 0);
  assert.equal(routeCount(peer, "ipv6", "imported"), null);
  assert.equal(routeCount(peer, "ipv4", "exported"), null);
  peer.session.channels.ipv6.enabled = false;
  assert.equal(routeCount(peer, "ipv4", "exported"), 12);
  assert.equal(routeCount(peer, "ipv6", "exported"), null);
  assert.equal(protocolPresentation({ runtime: { reachable: false } }, peer).className, "down");
  peer.session.enabled = false;
  assert.equal(protocolPresentation({ runtime: { reachable: true } }, peer).className, "disabled");
});

test("quick jump indexes assigned Static prefixes once per list and omits range patterns and raw source", () => {
  const staticRoute = { id: "origin", label: "Origin", name: "demo_static4", nodeId: "edge", defineId: "shared",
    raw: "private-static-raw", routes: [{ prefix: "192.0.2.0/24" }] };
  const items = jumpItems({
    nodes: [{ id: "edge", name: "Router", routerId: "192.0.2.1" }], peers: [], sessions: [],
    defines: [{ id: "shared", type: "cidr4", label: "Local", name: "LOCAL", entries: ["198.51.100.0/24", "203.0.113.0/24+"] }],
    staticProtocols: [staticRoute, { ...staticRoute, id: "other", name: "other_static4", routes: undefined }],
    functions: [{ id: "fn", name: "fn_name", label: "Policy", source: "private-fn-raw" }],
  });
  for (const term of ["demo_static4", "192.0.2.0/24"]) {
    assert.deepEqual(findDestinations(items, term).map(item => item.target), [{ kind: "resource", id: "statics", resourceId: "origin" }]);
  }
  assert.equal(findDestinations(items, "198.51.100.0/24").length, 2);
  for (const term of ["203.0.113.0/24", "private-static-raw", "private-fn-raw"]) assert.deepEqual(findDestinations(items, term), []);
});
