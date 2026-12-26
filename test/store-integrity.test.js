import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryDatabase } from "../src/database.js";
import { migrationArchiveKey } from "../src/inventory-migrations.js";
import { InventoryStore } from "../src/store.js";

function createStore(database, dataDir = "/unused") {
  return new InventoryStore({
    database, dataDir, nodesPath: path.join(dataDir, "nodes.json"),
    legacySessionPath: path.join(dataDir, "session.json"),
  });
}
const old = { version: 28, nodes: [], sessions: [] };

test("eight concurrent initializers archive exactly the prior revision, and restarts never copy the normalized state", async () => {
  const db = new MemoryDatabase();
  await db.createState("inventory", old);
  const snapshots = await Promise.all(Array.from({ length: 8 }, () => createStore(db).read()));
  snapshots.forEach(snapshot => assert.deepEqual(snapshot, snapshots[0]));
  const archive = await db.readState(migrationArchiveKey("inventory", 1));
  assert.deepEqual(archive, { revision: 1, value: old });
  assert.equal((await db.readState("inventory")).revision, 2);
  await createStore(db).read();
  assert.equal((await db.readState("inventory")).revision, 2);
  assert.equal(await db.readState(migrationArchiveKey("inventory", 2)), null);
});

test("an already occupied archive key preserves both snapshots and can never be repurposed", async () => {
  const db = new MemoryDatabase();
  const initial = await db.createState("inventory", old);
  const key = migrationArchiveKey("inventory", 1);
  const unrelated = await db.createState(key, { retained: true });
  await assert.rejects(createStore(db).read(), { code: "INVENTORY_ARCHIVE_CONFLICT" });
  assert.deepEqual(await db.readState("inventory"), initial);
  assert.deepEqual(await db.readState(key), unrelated);
});

test("migration confirms the exact archive after a lost acknowledgement and never writes twice", async t => {
  const db = new MemoryDatabase();
  await db.createState("inventory", old);
  const replace = db.replaceState.bind(db);
  const writes = t.mock.method(db, "replaceState", async (...args) => {
    await replace(...args);
    throw new Error("lost commit response");
  });
  assert.equal((await createStore(db).read()).version, 31);
  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual((await db.readState(migrationArchiveKey("inventory", 1))).value, old);
});

test("invalid versions, unknown collections and malformed arrays cannot turn an inventory into an empty one", async () => {
  for (const raw of [
    {}, { version: 31 }, { ...old, nodes: null }, { ...old, sessions: null },
    { ...old, unrecognizedRoutes: ["198.51.100.0/24"] }, { ...old, prefixLists: [{ id: "unexpected" }] },
    ...[null, true, 0, -1, 2.2, "", {}, "31e0", "latest"].map(version => ({ ...old, version })),
  ]) {
    const db = new MemoryDatabase();
    const initial = await db.createState("inventory", raw);
    await assert.rejects(createStore(db).initialize(), { code: "INVENTORY_FORMAT_INVALID" });
    assert.deepEqual(await db.readState("inventory"), initial);
    assert.equal(await db.readState(migrationArchiveKey("inventory", 1)), null);
  }
});

test("after startup a newer inventory is never downgraded by reads, writes or mutation helpers", async () => {
  const db = new MemoryDatabase();
  await db.createState("inventory", old);
  const store = createStore(db);
  const initial = await store.read();
  const future = { ...initial, version: 32, futureSecret: "only-for-this-test" };
  const blocked = { code: "INVENTORY_VERSION_TOO_NEW" };
  await assert.rejects(store.replace(initial, future), blocked);
  await assert.rejects(store.write(future), blocked);
  const persisted = await db.replaceState("inventory", store.revisionOf(initial), future);
  await assert.rejects(store.read(), blocked);
  await assert.rejects(store.mutate(() => assert.fail("no mutation allowed")), blocked);
  await assert.rejects(store.write({ ...initial }), blocked);
  await assert.rejects(store.write(initial), { code: "STATE_CONFLICT" });
  assert.deepEqual(await db.readState("inventory"), persisted);
});

test("an explicit stale CAS is never acknowledged as our commit just because equal contents were written", async () => {
  const db = new MemoryDatabase();
  await db.createState("inventory", old);
  const store = createStore(db);
  const oldSnapshot = await store.read();
  const newSnapshot = await store.replace(oldSnapshot, structuredClone(oldSnapshot));
  await assert.rejects(store.replace(oldSnapshot, structuredClone(oldSnapshot)), { code: "STATE_CONFLICT" });
  await assert.rejects(store.write(oldSnapshot), { code: "STATE_CONFLICT" });
  assert.equal(store.revisionOf(await store.read()), store.revisionOf(newSnapshot));
});

test("acknowledgement after an intervening revision remains unknown despite equal final data", async t => {
  const db = new MemoryDatabase();
  await db.createState("inventory", old);
  const store = createStore(db);
  const before = await store.read();
  const replace = db.replaceState.bind(db);
  t.mock.method(db, "replaceState", async (key, revision, value) => {
    await replace(key, revision, value);
    await replace(key, revision + 1, value);
    throw new Error("lost commit response");
  });
  await assert.rejects(store.replace(before, structuredClone(before)), { code: "COMMIT_OUTCOME_UNKNOWN", status: 503 });
});

test("malformed legacy JSON never leaks parser excerpts or falls back to an empty inventory", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-invalid-import-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const filename of ["inventory.json", "nodes.json", "session.json"]) {
    const db = new MemoryDatabase();
    const file = path.join(dir, filename);
    const contents = "private-fixture-value: \n";
    await fs.writeFile(file, contents);
    await assert.rejects(createStore(db, dir).read(), error => {
      assert.equal(error.code, "INVENTORY_FORMAT_INVALID");
      assert.doesNotMatch(error.stack, /private-fixture-value/);
      return true;
    });
    assert.equal(await db.readState("inventory"), null);
    assert.equal(await fs.readFile(file, "utf8"), contents);
    await fs.unlink(file);
  }
});

test("single-session import keeps actual routes and never substitutes a demonstration prefix or an unrelated node", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-single-import-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = new MemoryDatabase();
  const store = createStore(db, dir);
  await fs.writeFile(path.join(dir, "nodes.json"), JSON.stringify([
    { id: "one", name: "Old node", transport: "agent", routerId: "192.0.2.1" },
  ]));
  const session = {
    name: "external", left: { nodeId: "one", address: "192.0.2.1", asn: 64500 },
    right: { name: "Peer", address: "192.0.2.2", asn: 64501 },
  };
  const save = () => fs.writeFile(path.join(dir, "session.json"), JSON.stringify(session));
  await save();
  await assert.rejects(store.initialize(), { code: "INVENTORY_LEGACY_SESSION_INVALID" });
  assert.equal(await db.readState("inventory"), null);
  session.left.advertisePrefix = "198.51.100.0/24";
  session.left.nodeId = "missing";
  await save();
  await assert.rejects(store.initialize(), { code: "INVENTORY_LEGACY_SESSION_INVALID" });
  session.left.nodeId = "one";
  await save();
  const state = await store.read();
  assert.equal(state.sessions[0].nodeId, "one");
  assert.deepEqual(state.defines[0].entries, ["198.51.100.0/24"]);
  assert.equal(state.sessions[0].channels.ipv4.exportDefineId, state.defines[0].id);
  assert.equal(state.staticProtocols[0].defineId, state.defines[0].id);
});

test("legacy import requires an explicit owner on a multi-node controller and can resume after correction", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-multi-import-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = new MemoryDatabase();
  const store = createStore(db, dir);
  const nodes = ["one", "two"].map((id, i) => ({ id, name: id, transport: "agent", routerId: "192.0.2." + (i + 1) }));
  const session = {
    name: "external", left: { address: "192.0.2.2", asn: 64500, advertisePrefix: "198.51.100.0/24" },
    right: { name: "Peer", address: "192.0.2.3", asn: 64501 },
  };
  const file = path.join(dir, "session.json");
  await fs.writeFile(path.join(dir, "nodes.json"), JSON.stringify(nodes));
  await fs.writeFile(file, JSON.stringify(session));
  await assert.rejects(store.initialize(), { code: "INVENTORY_LEGACY_SESSION_INVALID" });
  assert.equal(await db.readState("inventory"), null);
  assert.equal(await fs.readFile(file, "utf8"), JSON.stringify(session));

  session.left.nodeId = "two";
  await fs.writeFile(file, JSON.stringify(session));
  const state = await store.read();
  for (const collection of [state.sessions, state.peers, state.staticProtocols]) {
    assert.equal(collection[0].nodeId, "two");
  }
  assert.deepEqual(state.defines[0].nodeIds, ["two"]);
  delete session.left.nodeId;
  await fs.writeFile(file, JSON.stringify(session));
  await fs.writeFile(path.join(dir, "nodes.json"), JSON.stringify(nodes.slice(1)));
  assert.equal((await createStore(new MemoryDatabase(), dir).read()).sessions[0].nodeId, "two");
});
