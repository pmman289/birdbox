import test from "node:test";
import assert from "node:assert/strict";
import { mysqlConfiguration } from "../src/mysql-settings.js";
import { createDatabaseFromEnvironment, MySqlDatabase } from "../src/database.js";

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

test("a manual task confirmation locks the inventory revision but writes only the task ledger", async t => {
  const key = "inventory_source_policy_tasks";
  const { database, calls } = databaseWithConnections(t, {
    execute(operation, index, args, sql) {
      if (operation === "SELECT revision") {
        assert.equal(sql, "SELECT revision FROM birdbox_state WHERE state_key = ? FOR UPDATE");
        assert.deepEqual(args, ["inventory"]);
        return [index === 1 ? [] : [{ revision: index === 2 ? "8" : "7" }]];
      }
      assert.equal(operation, "UPDATE");
      assert.deepEqual(args, ['{"version":1,"tasks":[]}', key, 3]);
      return [{ affectedRows: 1 }];
    },
  });
  const confirm = expectedRevision => database.replaceState(key, 3, { version: 1, tasks: [] },
    { key: "inventory", expectedRevision, checkOnly: true });
  await assert.rejects(confirm(0), { code: "DATABASE_REVISION_INVALID" });
  await assert.rejects(confirm(7), { code: "STATE_CONFLICT" });
  await assert.rejects(confirm(7), { code: "STATE_CONFLICT" });
  assert.equal((await confirm(7)).revision, 4);
  assert.deepEqual(calls, [
    "1:borrow", "1:begin", "1:SELECT revision", "1:rollback", "1:release",
    "2:borrow", "2:begin", "2:SELECT revision", "2:rollback", "2:release",
    "3:borrow", "3:begin", "3:SELECT revision", "3:UPDATE", "3:commit", "3:release",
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

test("Compose socket uses the configured account and never silently falls back to TCP", () => {
  const env = {
    BIRDBOX_DB_SOCKET_PATH: "/run/birdbox-mysql/mysqld.sock", BIRDBOX_DB_HOST: "db",
    BIRDBOX_DB_USER: "test", BIRDBOX_DB_PASSWORD: "fixture:@/", BIRDBOX_DB_NAME: "custom",
  };
  assert.deepEqual(mysqlConfiguration(env), {
    socketPath: env.BIRDBOX_DB_SOCKET_PATH, user: "test", password: "fixture:@/", database: "custom",
  });
  for (const path of ["/", "relative", "/run/", "/run/mysql\0.sock"]) {
    assert.throws(() => mysqlConfiguration({ ...env, BIRDBOX_DB_SOCKET_PATH: path }), /socketPath/);
  }
  assert.throws(() => createDatabaseFromEnvironment({ ...env, BIRDBOX_DB_SSL: "true" }), /BIRDBOX_DB_SSL/);
  assert.equal(mysqlConfiguration({ ...env, BIRDBOX_DB_SOCKET_PATH: "" }).host, "db");
  assert.equal(mysqlConfiguration({ ...env, BIRDBOX_DATABASE_URL: "mysql://db.example.test/custom" }).host, "db.example.test");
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

test("a timed-out checkout never runs its operation when a connection later becomes available", async t => {
  const database = new MySqlDatabase({}, { acquireTimeoutMs: 10 });
  t.after(() => database.close());
  const checkout = Promise.withResolvers();
  const released = Promise.withResolvers();
  t.mock.method(database.pool, "getConnection", () => checkout.promise);
  await assert.rejects(database.readState("inventory"), { status: 503, code: "DATABASE_BUSY" });
  checkout.resolve({ release: released.resolve, execute: () => assert.fail("expired operation ran") });
  await released.promise;
});

test("a timed-out SQL statement destroys its physical connection even if the reply arrives later", async t => {
  const database = new MySqlDatabase({}, { queryTimeoutMs: 10 });
  t.after(() => database.close());
  const response = Promise.withResolvers();
  let destroyed = 0;
  t.mock.method(database.pool, "getConnection", async () => ({
    execute: () => response.promise,
    release: () => assert.fail("timed-out session released"),
    destroy: () => destroyed++,
  }));
  await assert.rejects(database.readState("inventory"), { status: 503, code: "DATABASE_TIMEOUT" });
  response.resolve([[{ revision: 1, document: "{}" }]]);
  assert.equal(destroyed, 1);
});

test("never retry a mutator after an ambiguous COMMIT, even when the driver reports a retryable SQL state", async t => {
  const database = new MySqlDatabase({});
  t.after(() => database.close());
  let mutations = 0;
  let discarded = 0;
  const error = Object.assign(new Error("no commit acknowledgement"), { sqlState: "40001" });
  t.mock.method(database.pool, "getConnection", async () => ({
    beginTransaction: async () => {},
    commit: async () => { throw error; },
    rollback: async () => assert.fail("commit outcome is unknown"),
    execute: async sql => sql.startsWith("SELECT") ? [[{ revision: 2, document: '{"count":1}' }]] : [{ affectedRows: 1 }],
    release: () => assert.fail("uncertain transaction returned to pool"),
    destroy: () => discarded++,
  }));
  await assert.rejects(database.mutateState("sample", {}, state => {
    mutations++;
    return { value: { count: state.count + 1 } };
  }), reason => reason === error);
  assert.equal(mutations, 1);
  assert.equal(discarded, 1);
});

test("database key aliases, invalid revisions and unsafe increments fail before any write", async t => {
  const { database, calls } = databaseWithConnections(t, {});
  await assert.rejects(database.replaceState("Inventory", 1, {}, { key: "inventory", expectedRevision: 1, value: {} }), /重复替换/);
  await assert.rejects(database.createState("x".repeat(65), {}), { code: "DATABASE_KEY_INVALID" });
  for (const revision of [0, -1, 0.2, true, "1e4", "9007199254740993", Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(database.replaceState("inventory", revision, {}), { code: "DATABASE_REVISION_INVALID" });
  }
  assert.deepEqual(calls, []);
});

test("unsafe stored revisions and corrupt JSON are rejected without printing document contents", async t => {
  const { database } = databaseWithConnections(t, {
    execute(_sql, index) {
      return [[{ revision: index === 1 ? "9007199254740993" : "1", document: "sensitive-fixture-value" }]];
    },
  });
  await assert.rejects(database.readState("inventory"), { code: "DATABASE_REVISION_INVALID" });
  await assert.rejects(database.readState("inventory"), error => {
    assert.equal(error.code, "DATABASE_DOCUMENT_INVALID");
    assert.doesNotMatch(error.stack, /sensitive-fixture-value/);
    return true;
  });
});

test("MySQL startup diagnostics never echo credentials from an underlying driver error", async t => {
  const database = new MySqlDatabase({}, { connectRetries: 1 });
  t.after(() => database.close());
  t.mock.method(database.pool, "getConnection", async () => {
    throw Object.assign(new Error("mysql://root:fixture-key@db/demo"), { code: "ECONNREFUSED" });
  });
  await assert.rejects(database.initialize(), error => {
    assert.equal(error.code, "DATABASE_UNAVAILABLE");
    assert.match(error.message, /ECONNREFUSED/);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /fixture-key/);
    return true;
  });
});

test("MySQL TLS is explicit and validates the server identity for URL and split DNS settings", async t => {
  for (const env of [
    { BIRDBOX_DATABASE_URL: "mysql://app:fixture@database.example.test/birdbox" },
    { BIRDBOX_DB_HOST: "database.example.test" },
  ]) {
    for (const setting of [undefined, "true", "false"]) {
      const db = createDatabaseFromEnvironment({ ...env, BIRDBOX_DB_SSL: setting });
      t.after(() => db.close());
      const configuration = db.pool.pool.config.connectionConfig;
      assert.equal(configuration.host, "database.example.test");
      if (setting === "true") {
        assert.equal(configuration.ssl.rejectUnauthorized, true);
        assert.equal(configuration.ssl.verifyIdentity, true);
      } else assert.equal(configuration.ssl, false);
    }
  }
  const ssl = { ca: "fixture-root", verifyIdentity: false, rejectUnauthorized: false };
  const db = new MySqlDatabase({ host: "db.example.test", ssl }, { ssl: true });
  t.after(() => db.close());
  assert.deepEqual(db.pool.pool.config.connectionConfig.ssl, {
    ca: "fixture-root", rejectUnauthorized: true, verifyIdentity: true,
  });
  assert.equal(ssl.verifyIdentity, false);
});

test("MySQL TLS mistakes fail before any connection is opened and never expose the DSN", () => {
  const base = "mysql://app:fixture-sensitive@db.example.test/birdbox";
  const cases = [
    ...["", "tru", "yes", "0", "TRUE"].map(BIRDBOX_DB_SSL => ({ BIRDBOX_DB_SSL })),
    ...["ssl=true", "ssl-mode=required", "tls=on"].map(query => ({ BIRDBOX_DATABASE_URL: base + "?" + query })),
    ...["127.0.0.1", "[::1]"].map(BIRDBOX_DB_HOST => ({ BIRDBOX_DB_HOST, BIRDBOX_DB_SSL: "true" })),
    { BIRDBOX_DATABASE_URL: base + "?socketPath=/run/mysql.sock", BIRDBOX_DB_SSL: "true" },
  ];
  for (const env of cases) {
    assert.throws(() => createDatabaseFromEnvironment(env), error => {
      assert.match(error.message, /BIRDBOX_DB_SSL/);
      assert.doesNotMatch(error.message, /fixture-sensitive/);
      return true;
    });
  }
});
