import assert from "node:assert/strict";
import test from "node:test";

import { summarizeInventoryHealth } from "../src/dashboard-service.js";
import { setupResourceApi } from "./helpers/resource-api.js";
import {
  editorSessionSnapshot, runtimeDashboardSnapshot, sessionProtocolEnabledSnapshot,
} from "../apps/web/src/dashboard/session-control-state.ts";
import {
  adoptDashboardSnapshot, clearDashboard, loadDashboard, readDashboardSnapshot,
  refreshDashboardRuntime, setDashboardSnapshot, useDashboardStore,
} from "../apps/web/src/dashboard/dashboard-store.ts";

function initial() {
  const nodes = [{ id: "one", name: "One" }, { id: "two", name: "Two" }];
  const session = { id: "x", nodeId: "one", peerId: "p", enabled: true, protocolName: "ext" };
  const sessions = [session,
    { ...session, id: "y", peerId: "i", protocolName: "internal", sessionType: "ibgp" },
    { ...session, id: "z", peerId: "q", nodeId: "two" },
    { ...session, id: "off", peerId: "o", protocolName: "off", enabled: false },
  ];
  const protocol = { name: "ext", configured: true, established: true, disabled: false, imported: 14, state: "Established" };
  const peer = { id: "p", nodeId: "one", session, protocol };
  const collections = {
    defines: [], functions: [], filters: [], rpki: [], staticProtocols: [],
    directProtocols: [], kernelProtocols: [], pipeProtocols: [], sourcePolicies: [],
  };
  const inventory = {
    version: 31, ...collections, nodes, sessions, peers: [peer], ospfDomains: [], ibgpDomains: [], ospfLayout: {},
  };
  const runtime = { nodeId: "one", reachable: true, bird2: true, protocols: [protocol, { ...protocol, name: "internal" }] };
  const other = { ...runtime, nodeId: "two", protocols: [protocol] };
  const dashboard = {
    ...collections, inventoryRevision: 1, selection: { nodeId: "one", peerId: "p" },
    config: "", events: [], cidrDefines: { ipv4: [], ipv6: [] },
    node: nodes[0], inventory, selectedPeer: peer, peers: [peer], runtime, established: true,
    health: summarizeInventoryHealth(inventory, [runtime, other]),
  };
  const response = { nodeId: "one", runtime, sessions: sessions.filter(item => item.nodeId === "one"), config: "live", events: [] };
  return { dashboard, response, other };
}

test("node refresh and initial dashboard agree on missing, disabled, offline and restored protocols", () => {
  const { dashboard, response, other } = initial();
  const { runtime } = response;
  assert.equal(dashboard.health.normalSessions, 3);
  const missing = runtimeDashboardSnapshot(dashboard, { ...response, runtime: { ...runtime, protocols: [] } });
  assert.equal(missing.selectedPeer.protocol.state, null);
  assert.equal(missing.selectedPeer.protocol.imported, null);
  assert.equal(missing.selectedPeer.protocol.configured, false);
  assert.equal(missing.established, false);
  assert.equal(missing.health.normalSessions, 1);
  assert.equal(missing.health.nodeStatuses[0].status, "warning");
  let snapshot = missing;
  for (const next of [
    { ...runtime, protocols: runtime.protocols.map(item => ({ ...item, disabled: true })) },
    { ...runtime, reachable: false }, { ...runtime, bird2: false }, runtime,
  ]) {
    snapshot = runtimeDashboardSnapshot(snapshot, { ...response, runtime: next });
    assert.deepEqual(snapshot.health, summarizeInventoryHealth(dashboard.inventory, [next, other]));
    assert.equal(snapshot.established, next === runtime);
    assert.equal(snapshot.health.activeSessions, 3);
  }
  assert.equal(dashboard.selectedPeer.protocol.imported, 14);
  assert.equal(runtimeDashboardSnapshot(snapshot, { ...response, runtime: other }), snapshot);
});

test("session control and editor changes update node and global counts together without touching a namesake on another node", () => {
  const { dashboard, response } = initial();
  assert.equal(sessionProtocolEnabledSnapshot(dashboard, "z", false), dashboard);
  const stopped = sessionProtocolEnabledSnapshot(dashboard, "x", false);
  assert.equal(stopped.health.normalSessions, 2);
  assert.equal(stopped.health.nodeStatuses[0].normalSessions, 1);
  assert.equal(stopped.health.nodeStatuses[1].normalSessions, 1);
  assert.equal(stopped.health.nodeStatuses[0].status, "warning");
  const renamed = { ...response.sessions[0], protocolName: "new" };
  const applied = editorSessionSnapshot(dashboard, "p", renamed, { session: renamed, config: "edited", established: false });
  assert.equal(applied.selectedPeer.protocol.state, "Starting");
  assert.equal(applied.established, false);
  assert.equal(applied.health.normalSessions, 2);
  assert.equal(applied.config, "edited");
  assert.deepEqual(applied.runtime.protocols.map(item => item.name), ["internal", "new"]);
  assert.equal(editorSessionSnapshot(applied, "other", null), applied);
  const deleted = editorSessionSnapshot(applied, "p", null);
  assert.equal(deleted.selectedPeer.protocol, null);
  assert.equal(deleted.health.activeSessions, 2);
  assert.equal(deleted.health.status, "ready");
});

test("an old refresh cannot block or overwrite a new selection or a later login", async (t) => {
  const { dashboard, response } = initial();
  const pending = [];
  const oldWindow = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  t.after(() => { clearDashboard(); globalThis.window = oldWindow; });
  t.mock.method(globalThis, "fetch", (_url, { signal }) => new Promise(resolve => pending.push({ signal, resolve })));
  setDashboardSnapshot(dashboard);
  const old = refreshDashboardRuntime();
  const load = loadDashboard("one", "p");
  assert.equal(pending[0].signal.aborted, true);
  pending[1].resolve(Response.json(dashboard));
  await load;
  const beforeLogout = refreshDashboardRuntime();
  clearDashboard();
  assert.equal(pending[2].signal.aborted, true);
  setDashboardSnapshot(dashboard);
  const live = refreshDashboardRuntime();
  pending[0].resolve(Response.json({ ...response, config: "stale" }));
  pending[2].resolve(Response.json({ ...response, config: "logged out" }));
  assert.equal(await old, null);
  assert.equal(await beforeLogout, null);
  assert.equal(await refreshDashboardRuntime(), null);
  assert.equal(pending.length, 4);
  pending[3].resolve(Response.json(response));
  await live;
  assert.equal(useDashboardStore().dashboard.value.config, "live");
});

test("concurrent dashboards only share unfinished inspections from the same revision", async (t) => {
  const h = await setupResourceApi(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  h.failures.set("one:bird.inspect", async () => { started.resolve(); await gate.promise; });
  const reads = () => h.calls.filter(call => call.nodeId === "one" && call.method === "bird.inspect").length;
  const first = h.request("GET", "/api/dashboard?nodeId=one").then(r => r.statusCode);
  await started.promise;
  const second = h.request("GET", "/api/dashboard?nodeId=two").then(r => r.statusCode);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads(), 1);
  const state = await h.store.read();
  const draft = structuredClone(state);
  draft.nodes[0].name = "renamed";
  await h.store.replace(state, draft);
  const third = h.request("GET", "/api/dashboard").then(r => r.statusCode);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second, third]), [200, 200, 200]);
  assert.equal(reads(), 2);
  assert.equal((await h.request("GET", "/api/dashboard")).statusCode, 200);
  assert.equal(reads(), 3);
});

test("a background health read merges with the latest live snapshot and never crosses revision boundaries", async t => {
  const { dashboard, response } = initial();
  const { refreshOtherNodeHealth } = await import("../apps/web/src/dashboard/dashboard-store.ts");
  const original = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  t.after(() => { clearDashboard(); globalThis.window = original; });
  const pending = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => new Promise(resolve => pending.push({ url, signal, resolve })));
  const partial = {
    ...dashboard, inventoryRevision: 4, healthScope: "selected",
    health: summarizeInventoryHealth({ ...dashboard.inventory, nodes: [dashboard.node] }, [dashboard.runtime]),
  };
  const store = useDashboardStore();
  const open = loadDashboard("one", "p");
  assert.match(pending[0].url, /health=selected/);
  pending[0].resolve(Response.json(partial));
  await open;
  assert.equal(store.healthLoading.value, true);
  assert.equal(pending[1].url, "/api/nodes/health?exclude=one");
  const live = refreshDashboardRuntime();
  pending[1].resolve(Response.json({ inventoryRevision: 4, nodeStatuses: dashboard.health.nodeStatuses.slice(1) }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.dashboard.value.health.totalNodes, 2);
  assert.equal(store.dashboard.value.healthScope, undefined);
  pending[2].resolve(Response.json({ ...response, inventoryRevision: 4 }));
  await live;
  assert.equal(store.dashboard.value.config, "live");
  assert.equal(store.dashboard.value.health.totalNodes, 2);
  const outdated = refreshOtherNodeHealth();
  pending[3].resolve(Response.json({ inventoryRevision: 6, nodeStatuses: [] }));
  await outdated;
  assert.equal(store.inventoryChanged.value, true);
  const mismatched = refreshDashboardRuntime();
  pending[4].resolve(Response.json({ ...response, inventoryRevision: 6, config: "mismatch" }));
  await mismatched;
  assert.equal(store.dashboard.value.config, "live");
  clearDashboard();
  assert.equal(store.inventoryChanged.value, false);
  assert.equal(store.healthError.value, "");
});

test("invalid success bodies never replace the active dashboard or dismiss a revision warning", async t => {
  const { dashboard } = initial();
  const previous = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  t.after(() => { clearDashboard(); globalThis.window = previous; });
  setDashboardSnapshot(dashboard);
  const store = useDashboardStore();
  const generation = store.loadGeneration.value;
  store.inventoryChanged.value = true;
  let body;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (body of [{}, null, { ...dashboard, peers: null }, { ...dashboard, health: {} },
    { ...dashboard, selection: { nodeId: "other", peerId: "p" } },
    { ...dashboard, inventory: { ...dashboard.inventory, sessions: [null] } }]) {
    await assert.rejects(loadDashboard(), /控制器/);
    assert.equal(store.dashboard.value, dashboard);
    assert.equal(store.inventoryChanged.value, true);
    assert.equal(store.loadGeneration.value, generation);
    assert.equal(store.loading.value, false);
  }
  body = {};
  await assert.rejects(refreshDashboardRuntime(), /运行信息/);
  assert.equal(store.dashboard.value, dashboard);
});

test("reviewing a peer never publishes its dashboard before confirmation or across generations", async t => {
  const { dashboard } = initial();
  const previous = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  t.after(() => { clearDashboard(); globalThis.window = previous; });
  setDashboardSnapshot(dashboard);
  const store = useDashboardStore();
  const generation = store.loadGeneration.value;
  store.inventoryChanged.value = true;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, "/api/dashboard?health=selected&nodeId=one&peerId=p");
    return Response.json({ ...dashboard, inventoryRevision: 2, config: "new" });
  });
  const compared = await readDashboardSnapshot("one", "p");
  assert.equal(store.dashboard.value, dashboard);
  assert.equal(store.inventoryChanged.value, true);
  assert.equal(adoptDashboardSnapshot(compared, generation), true);
  assert.equal(store.dashboard.value.config, "new");
  assert.equal(store.inventoryChanged.value, false);
  assert.equal(store.loadGeneration.value, generation + 1);
  assert.equal(adoptDashboardSnapshot(dashboard, generation + 1), false);
  assert.equal(adoptDashboardSnapshot(compared, generation), false);
  clearDashboard();
  setDashboardSnapshot(dashboard);
  assert.equal(adoptDashboardSnapshot(compared, generation + 1), false);
  assert.equal(store.dashboard.value, dashboard);
});

test("a replacement Peer cannot take over an edited draft, including edits made after an earlier discard confirmation", async t => {
  const previous = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  t.after(() => { clearDashboard(); globalThis.window = previous; });
  const { dashboard } = initial();
  const store = useDashboardStore();
  setDashboardSnapshot(dashboard);
  const generation = store.loadGeneration.value;
  const replacement = structuredClone(dashboard);
  replacement.inventoryRevision++;
  replacement.selection.peerId = "other";
  replacement.selectedPeer = { id: "other", nodeId: "one", session: null, protocol: null };
  replacement.peers = [replacement.selectedPeer];
  replacement.inventory.peers = replacement.peers;
  replacement.inventory.sessions = [];
  const first = Symbol("approved");
  store.selectionLock.value = first;
  let finish;
  const input = new Promise(resolve => { finish = resolve; });
  t.mock.method(globalThis, "fetch", async () => { await input; return Response.json(replacement); });
  const pending = loadDashboard("one", "other", first);
  store.selectionLock.value = Symbol("later edits");
  finish();
  assert.equal(await pending, null);
  assert.equal(store.dashboard.value, dashboard);
  assert.equal(store.loadGeneration.value, generation);
  assert.equal(store.inventoryChanged.value, true);
  assert.equal(store.selectionLost.value, true);
  assert.equal(await loadDashboard("one", "p"), null);
  assert.equal(adoptDashboardSnapshot(replacement, generation), false);
  assert.deepEqual(await loadDashboard("one", "p", store.selectionLock.value), replacement);
  assert.equal(store.selectionLost.value, false);
  assert.equal(store.inventoryChanged.value, false);
});
