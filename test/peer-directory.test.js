import test from "node:test";
import assert from "node:assert/strict";
import { computed, effectScope, nextTick, shallowRef } from "vue";
import { indexPeers, peerMatches, usePeerDirectory } from "../apps/web/src/dashboard/peer-directory.ts";
import { RoutePages, matchesQuery, routeQuery } from "../apps/web/src/dashboard/route-pages.ts";

function peer(id) {
  return {
    id: "peer" + id, name: "香港分区 " + id, address: "192.0.2." + id, asn: 64530 + id,
    session: { sessionType: "ebgp", protocolName: "transit_" + id, enabled: true },
    protocol: { configured: true, established: true },
    password: "redacted-value",
  };
}

test("peer directory prioritizes errors, searches words in any order and excludes managed iBGP", () => {
  const rows = indexPeers({
    runtime: { reachable: true, bird2: true },
    peers: [
      peer(11), { ...peer(8), protocol: { configured: false } }, { ...peer(2), protocol: { state: "Idle" } },
      { ...peer(1), managedBy: { kind: "ibgp-domain" } }, { ...peer(5), session: { sessionType: "ibgp" } },
      { ...peer(9), session: null }, { ...peer(6), protocol: { configured: true, disabled: true } },
    ],
  });
  const ids = (query = "", status = "all", config = "all", order = "priority") =>
    peerMatches(rows, query, status, config, order).map(item => item.peer.id);
  assert.deepEqual(ids(), ["peer2", "peer8", "peer11", "peer6", "peer9"]);
  assert.deepEqual(ids(""), ids());
  assert.deepEqual(ids("AS64541   TRANSIT_   香港"), ["peer11"]);
  assert.deepEqual(ids("redacted-value"), []);
  assert.deepEqual(ids("", "attention"), ["peer2", "peer8"]);
  assert.deepEqual(ids("192.0.2", "attention", "unconfigured"), []);
  assert.deepEqual(ids("", "all", "configured", "asn"), ["peer2", "peer6", "peer8", "peer11"]);
  assert.deepEqual(ids("", "all", "unconfigured"), ["peer9"]);
});

test("directory keyboard navigation crosses pages, wraps the last row, and follows an external selection", async t => {
  const dashboard = shallowRef({ runtime: { reachable: true, bird2: true }, peers: Array.from({ length: 1001 }, (_, i) => peer(i)) });
  const selected = shallowRef("peer970");
  const scope = effectScope();
  t.after(() => scope.stop());
  const state = scope.run(() => usePeerDirectory(dashboard, computed(() => selected.value)));
  assert.equal(state.visible.value.length, 20);
  assert.equal(state.page.value, 49);
  state.movePage(1);
  assert.equal(state.moveFocus(-1), 0);
  assert.equal(state.page.value, 51);
  assert.equal(state.visible.value.length, 1);
  assert.equal(state.moveFocus(1), 0);
  assert.equal(state.page.value, 1);
  assert.equal(state.moveFocus(20), 0);
  assert.equal(state.page.value, 2);
  selected.value = "peer981";
  await nextTick();
  assert.equal(state.page.value, 50);
  state.searchTerm.value = "nonexistent";
  assert.equal(state.page.value, 1);
  assert.equal(state.visible.value.length, 0);
  assert.equal(state.moveFocus(8), -1);
  state.clearFilters();
  state.revealSelection();
  assert.equal(state.page.value, 50);
  dashboard.value = { ...dashboard.value, peers: [peer(2)] };
  await nextTick();
  assert.equal(state.page.value, 1);
});

test("route page identity, TTL, row and byte bounds prevent unrelated or excessive cached responses", () => {
  const pages = new RoutePages();
  const query = { session: { id: "session", protocolName: "edge" }, family: "ipv6", direction: "export", page: 10 };
  const source = { ...query, pageSize: 200, routes: [], truncated: false };
  assert.equal(routeQuery(query), "/api/sessions/session/routes?family=ipv6&direction=export&page=10&pageSize=200");
  assert.ok(matchesQuery(source, query));
  for (const override of [
    { family: "ipv4" }, { page: 9 }, { session: { ...source.session, protocolName: "other" } },
    { direction: "import" }, { pageSize: 80 }, { routes: new Array(201).fill({}) }, { routes: [null] },
  ]) assert.equal(matchesQuery({ ...source, ...override }, query), false);
  for (let i = 0; i < 6; i++) pages.keep(String(i), source, 100);
  assert.equal(pages.get("0", 110), source);
  pages.keep("6", source, 120);
  assert.equal(pages.get("1", 130), undefined);
  assert.equal(pages.get("0", 15099), source);
  assert.equal(pages.get("0", 15100), undefined);
  pages.keep("2", { ...source, routes: [{ prefix: "::/0", summary: "", details: "a".repeat(524288) }] });
  assert.equal(pages.get("2"), undefined);
  pages.clear();
  assert.equal(pages.get("6", 130), undefined);
});
