import test from "node:test";
import assert from "node:assert/strict";
import { mysqlConfiguration } from "../src/mysql-settings.js";
import { MySqlDatabase } from "../src/database.js";

function databaseWithConnections(t, handlers) {
  const database = new MySqlDatabase({});
  const calls = [];
  let count = 0;
  t.mock.method(database.pool, "getConnection", async () => {
    const index = ++count;
    const record = action => calls.push(`${index}:${action}`);
    record("borrow");
    return {
      async beginTransaction() { record("begin"); },
      async commit() { record("commit"); },
      async rollback() { record("rollback"); await handlers.rollback?.(index); },
      async execute(sql, values) {
        const operation = sql.match(/RELEASE_LOCK|GET_LOCK|INSERT|SELECT revision|UPDATE/)?.[0];
        record(operation);
        return handlers.execute(operation, index, values, sql);
      },
      release() { record("release"); },
      destroy() { record("destroy"); },
    };
  });
  t.after(() => database.close());
  return { database, calls };
}

test("invalid lock options fail before borrowing a MySQL connection", async t => {
  const { database, calls } = databaseWithConnections(t, {});
  await assert.rejects(database.withLock("test", () => {}, { timeoutMs: -1 }), /锁超时/);
  assert.deepEqual(calls, []);
});

test("lock acquisition failure destroys only a connection with an uncertain lock outcome", async t => {
  const { database, calls } = databaseWithConnections(t, {
    execute(_sql, index) {
      if (index === 1) throw new Error("reply lost");
      return [[{ acquired: 0 }]];
    },
  });
  await assert.rejects(database.withLock("test", () => assert.fail()), /reply lost/);
  await assert.rejects(database.withLock("test", () => assert.fail()), { code: "DEPLOYMENT_LOCKED" });
  assert.deepEqual(calls, ["1:borrow", "1:GET_LOCK", "1:destroy", "2:borrow", "2:GET_LOCK", "2:release"]);
});

test("a failed or unconfirmed unlock cannot return a locked session to the pool or mask a result", async t => {
  const { database, calls } = databaseWithConnections(t, {
    execute(sql, index) {
      if (sql === "GET_LOCK") return [[{ acquired: 1 }]];
      if (index === 1) throw new Error("release failed");
      return [[{ released: index === 2 ? null : 1 }]];
    },
  });
  assert.equal(await database.withLock("test", () => 42), 42);
  const failure = new Error("operation failed");
  await assert.rejects(database.withLock("test", () => { throw failure; }), error => error === failure);
  assert.equal(await database.withLock("test", () => 43), 43);
  assert.deepEqual(calls.filter(item => item.endsWith("release") || item.endsWith("destroy")), [
    "1:destroy", "2:destroy", "3:release",
  ]);
});

test("a failed rollback discards the transaction connection and preserves the original error", async t => {
  const failure = new Error("write failed");
  const { database, calls } = databaseWithConnections(t, {
    execute() { throw failure; },
    rollback() { throw new Error("connection lost"); },
  });
  await assert.rejects(database.mutateState("test", {}, () => assert.fail()), error => error === failure);
  assert.deepEqual(calls, ["1:borrow", "1:begin", "1:INSERT", "1:rollback", "1:destroy"]);
});

test("a deadlock releases its connection before the retry delay starts", async t => {
  const { database, calls } = databaseWithConnections(t, {
    execute(sql, index) {
      if (index === 1) throw Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" });
      if (sql === "SELECT revision") return [[{ revision: 12, document: '{"count":2}' }]];
      return [];
    },
  });
  t.mock.method(globalThis, "setTimeout", callback => { calls.push("backoff"); queueMicrotask(callback); });
  const outcome = await database.mutateState("test", {}, ({ count }) => ({ value: { count: count + 1 } }));
  assert.deepEqual(outcome, { value: { count: 3 }, revision: 13, result: undefined });
  assert.deepEqual(calls, [
    "1:borrow", "1:begin", "1:INSERT", "1:rollback", "1:release", "backoff",
    "2:borrow", "2:begin", "2:INSERT", "2:SELECT revision", "2:UPDATE", "2:commit", "2:release",
  ]);
});

test("a paired MySQL CAS rolls the journal back when the inventory update fails", async t => {
  const writes = [];
  const { database, calls } = databaseWithConnections(t, {
    execute(operation, index, args, sql) {
      if (operation === "SELECT revision") {
        assert.match(sql, /FOR UPDATE$/);
        return [[{ revision: 8, document: '{"state":"new"}' }]];
      }
      assert.equal(operation, "UPDATE");
      writes.push(args);
      return [{ affectedRows: index === 1 && args[1] === "inventory" ? 0 : 1 }];
    },
  });
  const commit = () => database.replaceState("inventory", 7, { state: "new" }, {
    key: "deployment_journal", expectedRevision: 3, value: { direction: "forward" },
  });
  await assert.rejects(commit(), { code: "STATE_CONFLICT" });
  const committed = await commit();
  assert.deepEqual(committed, { revision: 8, value: { state: "new" } });
  assert.deepEqual(await database.readState("inventory", { waitForWriter: true }), committed);
  assert.deepEqual(writes.slice(0, 2), [
    ['{"direction":"forward"}', "deployment_journal", 3],
    ['{"state":"new"}', "inventory", 7],
  ]);
  assert.deepEqual(writes.slice(2), writes.slice(0, 2));
  assert.deepEqual(calls, [
    "1:borrow", "1:begin", "1:UPDATE", "1:UPDATE", "1:rollback", "1:release",
    "2:borrow", "2:begin", "2:UPDATE", "2:UPDATE", "2:commit", "2:release",
    "3:borrow", "3:begin", "3:SELECT revision", "3:commit", "3:release",
  ]);
});

test("a stale OSPF draft rolls back both inventory and journal in a three-row MySQL transaction", async t => {
  const updates = [];
  const { database, calls } = databaseWithConnections(t, {
    execute(operation, index, args) {
      assert.equal(operation, "UPDATE");
      updates.push(args[1]);
      return [{ affectedRows: index === 1 && args[1] === "inventory_ospf_drafts" ? 0 : 1 }];
    },
  });
  const drafts = { key: "inventory_ospf_drafts", expectedRevision: 5, value: {} };
  const journal = { key: "deployment_journal", expectedRevision: 12, value: { direction: "forward" } };
  const replace = () => database.replaceState("inventory", 7, { state: "new" }, drafts, journal);
  await assert.rejects(database.replaceState("inventory", 7, {}, drafts, drafts), /重复替换/);
  assert.deepEqual(calls, []);
  await assert.rejects(replace(), { code: "STATE_CONFLICT" });
  assert.equal((await replace()).revision, 8);
  const order = ["deployment_journal", "inventory", "inventory_ospf_drafts"];
  assert.deepEqual(updates, [...order, ...order]);
  assert.deepEqual(calls, [
    "1:borrow", "1:begin", "1:UPDATE", "1:UPDATE", "1:UPDATE", "1:rollback", "1:release",
    "2:borrow", "2:begin", "2:UPDATE", "2:UPDATE", "2:UPDATE", "2:commit", "2:release",
  ]);
});

test("MySQL URL and split environment settings pass raw IPv6 addresses to the transport", () => {
  assert.deepEqual(mysqlConfiguration({ BIRDBOX_DATABASE_URL: "mysql://user%40test:secret%3Afixture@[2001:db8::5]:3307/db%20name" }), {
    host: "2001:db8::5", port: 3307, database: "db name", user: "user@test", password: "secret:fixture",
  });
  for (const host of ["[::1]", "::1"]) assert.equal(mysqlConfiguration({ BIRDBOX_DB_HOST: host }).host, "::1");
  assert.equal(mysqlConfiguration({ BIRDBOX_DB_HOST: "db.internal" }).host, "db.internal");
});

test("MySQL sockets are explicit, decoded once and never fall back to a network host on invalid input", () => {
  const base = "mysql://user:fixture@localhost/demo";
  assert.deepEqual(mysqlConfiguration({ BIRDBOX_DATABASE_URL: base + "?socketPath=%2Frun%2Fdb%20test%2Fmysql.sock" }), {
    socketPath: "/run/db test/mysql.sock", user: "user", password: "fixture", database: "demo",
  });
  for (const invalid of ["", "/", "/directory/", "relative", "/run/%00.sock", "/tmp/a&socketPath=/tmp/b"]) {
    assert.throws(() => mysqlConfiguration({ BIRDBOX_DATABASE_URL: base + "?socketPath=" + invalid }), /socketPath/);
  }
});

test("malformed database URLs never retain credentials in startup diagnostics", () => {
  for (const input of ["mysql://root:fixture-key@[broken/db", "mysql://root:fixture-key%zz@db/test"]) {
    assert.throws(() => mysqlConfiguration({ BIRDBOX_DATABASE_URL: input }), error => {
      assert.match(error.message, /BIRDBOX_DATABASE_URL/);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /fixture-key/);
      return true;
    });
  }
});
