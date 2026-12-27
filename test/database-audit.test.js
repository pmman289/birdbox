import test from "node:test";
import assert from "node:assert/strict";
import { MemoryDatabase, MySqlDatabase } from "../src/database.js";
import { appendAuditEvent, listAuditEvents, listAuditPage } from "../src/mysql-audit.js";

function event(id, changes = {}) {
  return {
    occurredAt: "2026-12-25T00:00:00.000Z", requestId: `request-${id}`,
    actor: "admin", method: "POST", path: "/api/nodes", status: 201, outcome: "success",
    remoteAddress: null, userAgent: null, detail: null, ...changes,
  };
}

test("audit uses exclusive cursors independent of timestamps, subsequent arrivals and filter misses", async () => {
  const database = new MemoryDatabase();
  for (let id = 1; id <= 10; id++) {
    await database.appendAuditEvent(event(id, {
      actor: id === 3 ? "anonymous" : "admin",
      outcome: id % 2 ? "error" : "success",
      path: id === 1 ? "/api/other" : "/api/Segment_75%!\\",
      requestId: id === 1 ? "R-segment_75%!\\" : `request-${id}`,
    }));
  }
  const query = { actor: "admin", outcome: "error", search: "SEGMENT_75%!\\", limit: 2 };
  const first = await database.listAuditPage(query);
  assert.deepEqual(first.events.map(item => item.id), ["9", "7"]);
  assert.equal(first.nextBefore, "7");
  first.events[0].requestId = "changed";
  await database.appendAuditEvent(event("new", { outcome: "error", path: "/api/segment_75%!\\" }));
  const next = await database.listAuditPage({ ...query, before: first.nextBefore });
  assert.deepEqual(next.events.map(item => item.id), ["5", "1"]);
  assert.equal(next.nextBefore, null);
  assert.equal((await database.listAuditPage({ limit: 1, before: "10" })).events[0].requestId, "request-9");
  assert.equal((await database.listAuditPage({ limit: 1, before: "18446744073709551615" })).events[0].id, "11");
  assert.deepEqual((await database.listAuditPage({ limit: 25, search: "segment_%" })).events, []);
  assert.deepEqual(await database.listAuditPage({ limit: 25, before: "1" }), { events: [], nextBefore: null });
  assert.equal((await database.listAuditEvents())[0].id, 11);
});

test("audit validates cursors, paging limits and search strings at the persistence boundary", async () => {
  const database = new MemoryDatabase();
  for (const query of [
    { limit: 0 }, { limit: 101 }, { limit: 3.5 }, { before: "01" }, { before: "0" },
    { before: "18446744073709551616" }, { before: "1 OR 1=1" }, { search: "a\nb" },
    { actor: "user" }, { outcome: "ok" }, { search: "a".repeat(121) },
  ]) {
    await assert.rejects(database.listAuditPage({ limit: 10, ...query }), { status: 400 });
  }
});

test("audit retention wraps without exposing discarded records or reusing their sequence numbers", async () => {
  const database = new MemoryDatabase();
  const input = event(1);
  for (let index = 0; index < 50_003; index++) await database.appendAuditEvent(input);
  assert.deepEqual((await database.listAuditEvents(3)).map(item => item.id), [50_003, 50_002, 50_001]);
  const tail = await database.listAuditPage({ limit: 5, before: "7" });
  assert.deepEqual(tail.events.map(item => item.id), ["6", "5", "4"]);
  assert.equal(tail.nextBefore, null);
});

test("MySQL audit keeps large identifiers exact and treats LIKE metacharacters as data", async t => {
  const database = new MySqlDatabase({});
  t.after(() => database.close());
  const calls = [];
  t.mock.method(database.pool, "getConnection", async () => ({
    async execute(sql, parameters) {
      calls.push({ sql, parameters });
      const rows = ["18446744073709551614", "18446744073709551613", "18446744073709551612"].map(id => ({
        id, occurred_at: new Date("2026-12-25T00:00:00Z"), request_id: "abc",
        actor: "system", method: "PUT", path: "/api/foo", status: 403, outcome: "error",
        remote_address: null, user_agent: null, detail: '{"message":"denied"}',
      }));
      return [rows];
    },
    release() {},
  }));
  const before = "18446744073709551615";
  const page = await database.listAuditPage({ before, limit: 2, actor: "system", outcome: "error", search: "X%!_ OR 1=1" });
  const [{ sql, parameters }] = calls;
  assert.match(sql, /id < CAST\(\? AS UNSIGNED\)/);
  assert.doesNotMatch(sql, /OR 1=1/);
  assert.match(sql, /ORDER BY birdbox_audit_events.id DESC LIMIT 3/);
  assert.deepEqual(parameters, [before, "error", "system", "%x!%!!!_ or 1=1%", "%x!%!!!_ or 1=1%"]);
  assert.deepEqual(page.events.map(item => item.id), ["18446744073709551614", "18446744073709551613"]);
  assert.equal(page.nextBefore, "18446744073709551613");
  assert.equal(page.events[0].detail, "denied");
});

test("audit metadata round-trips with old messages, null detail and no arbitrary action or result strings", async () => {
  const memory = new MemoryDatabase();
  const rows = [];
  const connection = {
    async execute(sql, values) {
      if (sql.startsWith("INSERT")) {
        const [occurred_at, request_id, actor, method, path, status, outcome, remote_address, user_agent, detail] = values;
        rows.push({ id: String(rows.length + 1), occurred_at, request_id, actor, method, path, status, outcome, remote_address, user_agent, detail });
        return [{ insertId: rows.length }];
      }
      return [rows.toReversed()];
    },
  };
  for (const changes of [
    {}, { detail: "legacy" }, { path: "/api/nodes/setup-script", action: "rotate_credential" },
    { path: "/api/ospf", status: 503, outcome: "error", result: "commit_unknown", action: "save_ospf_draft", detail: "HTTP 503" },
    { action: "untrusted-raw-label", result: "constructor" },
  ]) {
    const input = event(rows.length, changes);
    await appendAuditEvent(connection, input);
    await memory.appendAuditEvent(input);
  }
  assert.deepEqual(rows.map(row => row.detail && JSON.parse(row.detail)), [
    null, { message: "legacy" }, { message: null, action: "rotate_credential" },
    { message: "HTTP 503", action: "save_ospf_draft", result: "commit_unknown" }, null,
  ]);
  assert.deepEqual(await listAuditEvents(connection, 100), await memory.listAuditEvents());
  assert.deepEqual(await listAuditPage(connection, { limit: 25 }), await memory.listAuditPage({ limit: 25 }));
  rows.push({ ...rows[0], id: "6", detail: JSON.stringify("legacy scalar") },
    { ...rows[0], id: "7", detail: { message: "legacy object", result: "untrusted-raw-label" } });
  const [object, scalar] = await listAuditEvents(connection, 100);
  assert.equal(object.detail, "legacy object");
  assert.equal(object.result, undefined);
  assert.equal(scalar.detail, "legacy scalar");
});

test("audit search matches localized preview names on old rows and enforces half-open time and exact IDs", async () => {
  const db = new MemoryDatabase();
  const path = "/api/sessions/preview";
  for (let i = 0; i < 4; i++) {
    await db.appendAuditEvent(event(i, { path, occurredAt: new Date(1700000000000 + i * 1000).toISOString(),
      ...(i ? { nodeIds: [i === 3 ? "r10" : "r1"], stage: "manual_preview", objectId: "upstream",
        protocolName: i === 3 ? "invalid name should not persist" : "demo_ebgp_0" } : {}) }));
  }
  const read = async filters => (await db.listAuditPage({ limit: 25, ...filters })).events.map(item => item.id);
  for (const search of ["预检 eBGP 会话", "eBGP预检", "sessions/preview"]) {
    assert.deepEqual(await read({ search }), ["4", "3", "2", "1"]);
  }
  assert.deepEqual(await read({ nodeId: "r1" }), ["3", "2"]);
  assert.deepEqual(await read({ search: "DEMO_EBGP_0" }), ["3", "2"]);
  assert.deepEqual(await read({ search: "upstream" }), ["4", "3", "2"]);
  assert.equal((await db.listAuditPage({ nodeId: "r10", limit: 1 })).events[0].protocolName, undefined);
  assert.deepEqual(await read({ from: "2023-11-14T22:13:21.000Z", until: "2023-11-14T22:13:22.000Z" }), ["2"]);
  for (const query of [{ nodeId: "%" }, { stage: "oops" }, { objectId: ["r"] }, { from: "bad" },
    { from: "2025-02-31T00:00:00.000Z" }, { from: "2025-01-01T00:00:00.000Z", until: "2025-01-01T00:00:00.000Z" }]) {
    await assert.rejects(db.listAuditPage({ ...query, limit: 5 }), { status: 400 });
  }
});
