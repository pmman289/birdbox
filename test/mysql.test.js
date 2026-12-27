import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { AuthStore } from "../src/auth.js";
import { createDatabaseFromEnvironment } from "../src/database.js";
import { InventoryStore } from "../src/store.js";

const mysqlUrl = process.env.BIRDBOX_TEST_MYSQL_URL;

async function openDatabase(context) {
  const database = createDatabaseFromEnvironment({
    NODE_ENV: "integration",
    BIRDBOX_DATABASE_URL: mysqlUrl,
    BIRDBOX_DB_POOL_SIZE: "1",
    BIRDBOX_DB_CONNECT_RETRIES: "3",
    BIRDBOX_DB_CONNECT_RETRY_MS: "100",
  });
  context.after(() => database.close());
  await database.initialize();
  assert.equal(database.connectionLimit, 2);
  return database;
}

test("MySQL commits inventory, journal and draft together even when the last row conflicts", {
  skip: !mysqlUrl,
}, async (context) => {
  const database = await openDatabase(context);
  const suffix = process.pid + "_" + Date.now();
  // The draft sorts last, so a conflict forces InnoDB to undo two updates.
  const inventoryKey = "inventory_" + suffix;
  const journalKey = "deployment_" + suffix;
  const draftKey = "ospf_" + suffix;
  const inventory = await database.createState(inventoryKey, { metric: 10 });
  const journal = await database.createState(journalKey, { direction: "rollback" });
  const draft = await database.createState(draftKey, { savedAt: 42 });
  const advance = { key: journalKey, expectedRevision: journal.revision, value: { direction: "forward" } };
  const clear = { key: draftKey, expectedRevision: draft.revision, value: {} };
  const next = { metric: 20 };
  await assert.rejects(
    database.replaceState(inventoryKey, inventory.revision, next, { ...clear, expectedRevision: draft.revision + 1 }, advance),
    { code: "STATE_CONFLICT" },
  );
  assert.deepEqual(await database.readState(inventoryKey), inventory);
  assert.deepEqual(await database.readState(journalKey), journal);
  assert.deepEqual(await database.readState(draftKey), draft);

  await database.replaceState(inventoryKey, inventory.revision, next, clear, advance);
  assert.deepEqual(await database.readState(inventoryKey), { revision: inventory.revision + 1, value: next });
  assert.deepEqual(await database.readState(journalKey), { revision: journal.revision + 1, value: advance.value });
  assert.deepEqual(await database.readState(draftKey), { revision: draft.revision + 1, value: clear.value });
});

test("MySQL commit confirmation waits for the previous writer instead of reading its old snapshot", {
  skip: !mysqlUrl,
}, async (context) => {
  const database = await openDatabase(context);
  const key = "confirm_" + process.pid + "_" + Date.now();
  const before = await database.createState(key, { phase: "before" });
  const after = { phase: "after" };
  const session = await database.pool.getConnection();
  try {
    await session.beginTransaction();
    await session.execute(
      "UPDATE birdbox_state SET document = ?, revision = revision + 1 WHERE state_key = ?",
      [JSON.stringify(after), key],
    );
    assert.deepEqual(await database.readState(key), before);
    const confirmation = database.readState(key, { waitForWriter: true });
    const waiting = Symbol("waiting");
    const early = await Promise.race([confirmation, new Promise(resolve => setTimeout(resolve, 50, waiting))]);
    await session.commit();
    assert.deepEqual(await confirmation, { revision: before.revision + 1, value: after });
    assert.equal(early, waiting);
  } finally {
    await session.rollback();
    session.release();
  }
});

test("persists inventory, revision conflicts, and multi-session auth in MySQL", {
  skip: !mysqlUrl,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-mysql-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const database = await openDatabase(context);

  const stateKey = `it_${process.pid}_${Date.now()}`;
  await database.createState(stateKey, { count: 0 });
  const initial = await database.readState(stateKey);
  const stateReadWhileLocked = await database.withLock(`nested_read_${process.pid}_${Date.now()}`, () => database.readState(stateKey));
  assert.deepEqual(stateReadWhileLocked, initial);
  const mutation = await database.mutateState(stateKey, { count: 0 }, async (current) => ({
    value: { count: current.count + 1 },
    result: "updated",
  }));
  assert.equal(mutation.result, "updated");
  assert.equal(mutation.value.count, 1);
  assert.equal(mutation.revision, initial.revision + 1);
  const unchanged = await database.mutateState(stateKey, { count: 0 }, async () => ({ result: "unchanged" }));
  assert.equal(unchanged.result, "unchanged");
  assert.equal(unchanged.revision, mutation.revision);

  // OSPF saves from multiple sessions can hit the same JSON row concurrently.
  // The database layer must retry transient InnoDB deadlocks instead of leaking
  // ER_LOCK_DEADLOCK as a controller 500 response.
  for (let round = 0; round < 20; round += 1) {
    await Promise.all(Array.from({ length: 4 }, () => database.mutateState(stateKey, { count: 0 }, (current) => ({
      value: { count: current.count + 1 },
    }))));
  }
  const concurrent = await database.readState(stateKey);
  assert.equal(concurrent.value.count, 81);
  assert.equal(concurrent.revision, mutation.revision + 80);
  await assert.rejects(
    () => database.replaceState(stateKey, initial.revision, { count: 99 }),
    (error) => error.code === "STATE_CONFLICT" && error.status === 409,
  );

  const journalKey = "companion_" + stateKey;
  const journal = await database.createState(journalKey, { direction: "rollback" });
  const advance = { key: journalKey, expectedRevision: journal.revision, value: { direction: "forward" } };
  await assert.rejects(database.replaceState(stateKey, initial.revision, { count: 99 }, advance), { code: "STATE_CONFLICT" });
  assert.deepEqual(await database.readState(journalKey, { waitForWriter: true }), journal);
  const updated = await database.replaceState(stateKey, concurrent.revision, { count: 100 }, advance);
  assert.deepEqual(await database.readState(stateKey), updated);
  assert.deepEqual(await database.readState(journalKey), { revision: journal.revision + 1, value: advance.value });

  let signalLocked;
  let releaseLock;
  const locked = new Promise((resolve) => { signalLocked = resolve; });
  const hold = new Promise((resolve) => { releaseLock = resolve; });
  const lockName = `deployment_${process.pid}_${Date.now()}`;
  const firstLock = database.withLock(lockName, async () => {
    signalLocked();
    await hold;
  });
  await locked;
  try {
    await assert.rejects(
      () => database.withLock(lockName, async () => undefined),
      (error) => error.code === "DEPLOYMENT_LOCKED" && error.status === 409,
    );
  } finally {
    releaseLock();
    await firstLock;
  }

  const dataDir = path.join(root, "data");
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(dataDir, "inventory.json"), JSON.stringify({
    version: 17,
    nodes: [],
    peers: [],
    defines: [],
    functions: [],
    filters: [],
    rpki: [],
    sessions: [],
  }));
  const inventoryKey = `inventory_it_${process.pid}_${Date.now()}`;
  const firstStore = new InventoryStore({
    database,
    dataDir,
    nodesPath: path.join(root, "missing-nodes.json"),
    legacySessionPath: path.join(root, "missing-session.json"),
    stateKey: inventoryKey,
  });
  const firstInventory = await firstStore.read();
  const secondStore = new InventoryStore({
    database,
    dataDir,
    nodesPath: path.join(root, "missing-nodes.json"),
    legacySessionPath: path.join(root, "missing-session.json"),
    stateKey: inventoryKey,
  });
  assert.deepEqual(await secondStore.read(), firstInventory);

  const authKey = `auth_it_${process.pid}_${Date.now()}`;
  const firstAuth = new AuthStore({ database, dataDir, stateKey: authKey });
  const token = await firstAuth.setup("mysql-integration-password", "mysql-integration-password");
  assert.equal((await firstAuth.status(token)).authenticated, true);
  await fs.writeFile(path.join(dataDir, "auth.json"), "not-json");
  const secondAuth = new AuthStore({ database, dataDir, stateKey: authKey });
  assert.equal((await secondAuth.status(token)).authenticated, true);
  const replacementToken = await secondAuth.login("mysql-integration-password");
  assert.notEqual(replacementToken, token);
  assert.equal((await secondAuth.status(token)).authenticated, true);
  assert.equal((await secondAuth.status(replacementToken)).authenticated, true);
  assert.equal((await secondAuth.revokeOtherSessions(replacementToken)), 1);
  assert.equal((await secondAuth.status(token)).authenticated, false);
  assert.equal((await secondAuth.status(replacementToken)).authenticated, true);

  const futureVersion = 2147483647;
  let incompatibleDatabase;
  await database.pool.execute(
    "INSERT INTO birdbox_schema_migrations (version, name) VALUES (?, ?)",
    [futureVersion, "future_test_schema"],
  );
  try {
    incompatibleDatabase = createDatabaseFromEnvironment({
      NODE_ENV: "integration",
      BIRDBOX_DATABASE_URL: mysqlUrl,
      BIRDBOX_DB_POOL_SIZE: "1",
      BIRDBOX_DB_CONNECT_RETRIES: "1",
      BIRDBOX_DB_CONNECT_RETRY_MS: "0",
    });
    await assert.rejects(
      () => incompatibleDatabase.initialize(),
      (error) => error.code === "DATABASE_SCHEMA_TOO_NEW" && error.status === 409,
    );
  } finally {
    await incompatibleDatabase?.close();
    await database.pool.execute("DELETE FROM birdbox_schema_migrations WHERE version = ?", [futureVersion]);
  }
});

test("MySQL HTTP deployment rolls back a node failure and confirms a lost commit response without reapplying", {
  skip: !mysqlUrl, timeout: 30_000,
}, async t => {
  const { setupResourceApi } = await import("./helpers/resource-api.js");
  const db = await openDatabase(t);
  // Use the real deployment lock and JSON records, with private names for this
  // test so an existing integration database keeps its own inventory and journal.
  const prefix = `deploy_${process.pid}_${Date.now()}_`;
  const reads = [];
  let lostResponse = false;
  const database = {
    initialize: () => db.initialize(),
    ping: () => db.ping(),
    withLock: (name, ...args) => db.withLock(prefix + name, ...args),
    createState: (key, ...args) => db.createState(prefix + key, ...args),
    mutateState: (key, ...args) => db.mutateState(prefix + key, ...args),
    readState(key, options) {
      if (lostResponse && options?.waitForWriter) reads.push(key);
      return db.readState(prefix + key, options);
    },
    async replaceState(key, revision, value, ...companions) {
      const changes = companions.map(item => ({ ...item, key: prefix + item.key }));
      const result = await db.replaceState(prefix + key, revision, value, ...changes);
      if (!lostResponse && key === "inventory" && companions.some(item => item.key === "deployment_journal")) {
        lostResponse = true;
        throw new Error("test connection closed after COMMIT");
      }
      return result;
    },
  };
  const h = await setupResourceApi(t, { database });
  const before = await database.readState("inventory");
  const preview = await h.request("POST", "/api/defines/preview", {
    name: "HTTP_NET", label: "全局前缀", nodeIds: null, type: "cidr4", entries: ["203.0.113.0/24"],
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const { resource, previewId, inventoryRevision, candidateHash, valid } = preview.json();
  assert.equal(valid, true);
  const save = () => h.request("POST", "/api/defines", {
    ...resource, mode: "apply", previewId, inventoryRevision, candidateHash,
  });
  const targets = method => h.calls.filter(call => call.method === method).map(call => call.nodeId);
  h.failures.set("two:bird.apply", "reload failed");
  assert.equal((await save()).statusCode, 502);
  assert.deepEqual(targets("bird.rollback"), ["two", "one"]);
  assert.deepEqual(await database.readState("inventory"), before);
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.deepEqual(await h.store.birdHistory.list(), []);
  assert.equal(lostResponse, false);

  h.failures.clear();
  h.calls.length = 0;
  const applied = await save();
  assert.equal(applied.statusCode, 201, applied.body);
  assert.equal(lostResponse, true);
  assert.deepEqual(reads, ["inventory", "deployment_journal", "inventory_bird_history", "inventory_bird_history_0"]);
  const snapshots = await h.store.birdHistory.list();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].revision, before.revision);
  assert.deepEqual(snapshots[0].sections, ["defines"]);
  assert.deepEqual(await h.store.birdHistory.read(before.revision), before.value);
  assert.deepEqual(targets("bird.apply"), ["one", "two"]);
  assert.deepEqual(targets("bird.rollback"), []);
  const durable = await database.readState("inventory");
  assert.equal(durable.revision, before.revision + 1);
  assert.deepEqual(durable.value.defines, [resource]);
  assert.equal((await h.deploymentService.readJournal()).active, null);
  h.calls.length = 0;
  assert.equal((await save()).statusCode, 409);
  assert.equal(h.calls.length, 0);
});

test("MySQL audit keyset pagination is literal and precise above Number.MAX_SAFE_INTEGER", {
  skip: !mysqlUrl,
}, async t => {
  const { appendAuditEvent, listAuditPage } = await import("../src/mysql-audit.js");
  const db = await openDatabase(t);
  // Shadow the table only on this connection. The test never writes to or
  // advances the auto-increment counter of the ordinary audit table.
  const connection = await db.pool.getConnection();
  try {
    const [[definition]] = await connection.query("SHOW CREATE TABLE birdbox_audit_events");
    assert.match(definition["Create Table"], /^CREATE TABLE /);
    await connection.query(definition["Create Table"].replace(/^CREATE TABLE /, "CREATE TEMPORARY TABLE "));
    await connection.query("ALTER TABLE birdbox_audit_events AUTO_INCREMENT = 9007199254740993");
    const write = (requestId, path, actor = "admin") => appendAuditEvent(connection, {
      occurredAt: "2026-12-25T00:00:00.000Z", requestId, actor, method: "POST", path, status: 200, outcome: "success",
      remoteAddress: null, userAgent: null, detail: "done",
    });
    await write("req-1", "/api/edge_%!");
    await write("req-2", "/api/edgeXabc!");
    await write("req-3", "/api/edge_%!", "anonymous");
    await write("req-Edge_%!", "/api/other");
    const query = { limit: 1, actor: "admin", outcome: "success", search: "EDGE_%!" };
    const first = await listAuditPage(connection, query);
    assert.deepEqual(first.events.map(item => item.id), ["9007199254740996"]);
    assert.equal(first.events[0].detail, "done");
    assert.equal(first.nextBefore, "9007199254740996");
    await write("req-4", "/api/edge_%!");
    const second = await listAuditPage(connection, { ...query, before: first.nextBefore });
    assert.deepEqual(second.events.map(item => item.id), ["9007199254740993"]);
    assert.equal(second.nextBefore, null);
    assert.deepEqual(await listAuditPage(connection, { ...query, before: "9007199254740993" }), { events: [], nextBefore: null });
    const rejected = {
      occurredAt: "2026-12-25T00:00:00.000Z", requestId: "rejected", actor: "admin", method: "POST",
      path: "/api/ospf/preview", status: 200, outcome: "error", result: "preflight_failed",
      remoteAddress: null, userAgent: null, detail: null,
    };
    const committed = { ...rejected, path: "/api/ospf", action: "apply_ospf", result: "cleanup_pending",
      requestId: "committed", status: 503, detail: "HTTP 503" };
    await appendAuditEvent(connection, rejected);
    await appendAuditEvent(connection, committed);
    const failed = await listAuditPage(connection, { outcome: "error", limit: 25 });
    assert.deepEqual(failed.events, [
      { ...committed, id: "9007199254740999" }, { ...rejected, id: "9007199254740998" },
    ]);
    assert.equal(failed.nextBefore, null);
    const preview = {
      ...rejected, method: "POST", path: "/api/sessions/preview", requestId: "matched",
      stage: "manual_preview", objectId: "transit_1", protocolName: "demo_ebgp_0", nodeIds: ["r1"],
    };
    await appendAuditEvent(connection, preview);
    await appendAuditEvent(connection, { ...preview, requestId: "other", nodeIds: ["r10"] });
    await appendAuditEvent(connection, { ...preview, requestId: "later", occurredAt: "2026-12-25T00:00:01.000Z" });
    const exact = { limit: 10, stage: "manual_preview", nodeId: "r1", objectId: "transit_1",
      from: preview.occurredAt, until: "2026-12-25T00:00:01.000Z" };
    for (const search of ["预检 eBGP 会话", "sessions/preview", "DEMO_EBGP_0", "transit_1"]) {
      const page = await listAuditPage(connection, { ...exact, search });
      assert.deepEqual(page.events.map(row => row.requestId), ["matched"]);
      assert.equal(page.events[0].protocolName, "demo_ebgp_0");
    }
    assert.deepEqual((await listAuditPage(connection, { ...exact, objectId: "TRANSIT_1" })).events, []);
  } finally {
    connection.destroy(); // Releases only this session's temporary table.
  }
});

test("MySQL concurrent initializers archive the original revision atomically and reject a reused backup key", {
  skip: !mysqlUrl,
}, async t => {
  const { migrationArchiveKey } = await import("../src/inventory-migrations.js");
  const database = await openDatabase(t);
  const key = `it_upgrade_${process.pid}_${Date.now()}`;
  const conflicting = key + "_alt";
  const archive = migrationArchiveKey(key, 1);
  const occupied = migrationArchiveKey(conflicting, 1);
  const scalar = key + "_scalar";
  const keys = [key, conflicting, archive, occupied, scalar];
  const createStore = stateKey => new InventoryStore({
    database, dataDir: "/unused", nodesPath: "/unused/nodes.json", legacySessionPath: "/unused/session.json", stateKey,
  });
  const original = {
    version: 28,
    nodes: [{ id: "old", name: "路由器", routerId: "192.0.2.4", transport: "agent", deploymentMode: "include" }],
    peers: [], sessions: [], defines: [], directProtocols: [], kernelProtocols: [],
  };
  try {
    await database.createState(key, original);
    const states = await Promise.all(Array.from({ length: 4 }, () => createStore(key).read()));
    assert.ok(states.every(state => state.version === 31 && state.nodes[0].name === "路由器"));
    assert.deepEqual(await database.readState(archive), { revision: 1, value: original });
    assert.equal((await database.readState(key)).revision, 2);
    await createStore(key).initialize();
    assert.equal((await database.readState(key)).revision, 2);

    // The archive sorts after the primary row. A duplicate insert must undo
    // the preceding UPDATE and leave both existing records byte-for-byte intact.
    await database.createState(conflicting, original);
    const saved = await database.createState(occupied, { preserved: true });
    await assert.rejects(createStore(conflicting).initialize(), { code: "INVENTORY_ARCHIVE_CONFLICT" });
    assert.deepEqual(await database.readState(conflicting), { revision: 1, value: original });
    assert.deepEqual(await database.readState(occupied), saved);

    // A JSON string is a valid scalar, not another document to parse.
    assert.deepEqual(await database.createState(scalar, "not a JSON object"), { revision: 1, value: "not a JSON object" });
  } finally {
    await database.pool.execute("DELETE FROM birdbox_state WHERE state_key IN (?, ?, ?, ?, ?)", keys);
  }
});

test("MySQL confirms authentication writes under a row lock after missing COMMIT replies", {
  skip: !mysqlUrl,
}, async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-mysql-auth-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const database = await openDatabase(t);
  const stateKey = "auth_ack_" + process.pid + "_" + Date.now();
  const auth = new AuthStore({ database, dataDir, stateKey });
  await auth.initialize();
  const mutate = database.mutateState.bind(database);
  const intercept = t.mock.method(database, "mutateState", async (...args) => {
    const receipt = await mutate(...args);
    if (args[0] === stateKey) throw new Error("test lost ack");
    return receipt;
  });
  const first = "mysql-setup-example", second = "mysql-password-change";
  const token = await auth.setup(first, first);
  const other = await auth.login(first);
  assert.notEqual(token, other);
  assert.equal(await auth.isAuthenticated(other), true);
  const rotated = await auth.changePassword(token, first, second, second);
  assert.equal(await auth.isAuthenticated(other), false);
  assert.equal(await auth.isAuthenticated(rotated), true);
  assert.equal(await auth.logout(rotated), true);
  assert.equal(await auth.isAuthenticated(rotated), false);
  assert.equal(intercept.mock.callCount(), 4);
});

test("MySQL binds manual rule tasks to inventory commits and confirms each task once without advancing inventory", {
  skip: !mysqlUrl, timeout: 30_000,
}, async t => {
  const { validateInventory } = await import("../src/bird-inventory.js");
  const db = await openDatabase(t);
  const second = await openDatabase(t);
  const key = "manual_" + process.pid + "_" + Date.now();
  const ledger = key + "_source_policy_tasks";
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-manual-mysql-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = database => new InventoryStore({ database, stateKey: key, dataDir,
    nodesPath: path.join(dataDir, "nodes.json"), legacySessionPath: path.join(dataDir, "session.json"),
  });
  const first = store(db);
  const concurrent = store(second);
  const node = { id: "manual", name: "Manual Router", transport: "local", routerId: "192.0.2.12" };
  const mapping = {
    id: "policy", label: "Manual egress", nodeIds: [node.id], enabled: true,
    rulePriorityBase: 10000, copyInternalRoutes: false,
    groups: [{ id: "gateway", sources: ["198.51.100.0/24"], egressAddress: "192.0.2.254", kernelTable: 500 }],
  };
  await db.createState(key, validateInventory({ nodes: [node] }));
  const before = await first.read();
  assert.equal(await second.readState(ledger), null);
  const next = validateInventory({ ...before, sourcePolicies: [mapping] });
  const change = await first.sourcePolicyTasks.prepare(before, next, first.revisionOf(before));
  assert.equal(change.change.expectedRevision, 0);
  await assert.rejects(first.replace(before, next, { ...change.change, expectedRevision: 9 }), { code: "STATE_CONFLICT" });
  assert.deepEqual((await concurrent.read()).sourcePolicies, []);
  assert.equal(await second.readState(ledger), null);

  const installed = await first.replace(before, next, change.change);
  const pending = await concurrent.sourcePolicyTasks.snapshot(concurrent);
  assert.equal(pending.inventoryRevision, first.revisionOf(installed));
  assert.deepEqual(pending.tasks.map(task => task.resourceId), [mapping.id]);
  const retire = await first.sourcePolicyTasks.prepare(installed, before, pending.inventoryRevision);
  await first.replace(installed, before, retire.change);
  const removed = await concurrent.sourcePolicyTasks.snapshot(concurrent);
  const [task] = removed.tasks;
  assert.equal(task.id, pending.tasks[0].id);
  assert.equal(task.operation, "delete");
  assert.ok(task.previousRules.some(rule => rule.source === "198.51.100.0/24"));
  assert.deepEqual(removed.state.sourcePolicies, []);
  const proof = { taskRevision: task.taskRevision, inventoryRevision: removed.inventoryRevision };
  const originalLedger = await db.readState(ledger);
  await assert.rejects(first.sourcePolicyTasks.confirm(first, task.id, { ...proof, inventoryRevision: pending.inventoryRevision }),
    { code: "STATE_CONFLICT" });
  assert.deepEqual(await second.readState(ledger), originalLedger);

  const attempts = await Promise.allSettled([first, concurrent].map(owner => owner.sourcePolicyTasks.confirm(owner, task.id, proof)));
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  assert.deepEqual(attempts.flatMap(result => result.status === "rejected" ? [result.reason.code] : []), ["STATE_CONFLICT"]);
  const restarted = store(db);
  const after = await restarted.sourcePolicyTasks.snapshot(restarted);
  assert.equal(after.inventoryRevision, proof.inventoryRevision);
  assert.equal((await second.readState(ledger)).revision, originalLedger.revision + 1);
  assert.deepEqual(after.tasks, []);
});
