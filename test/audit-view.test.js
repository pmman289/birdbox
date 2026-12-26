import test from "node:test";
import assert from "node:assert/strict";
import { auditPath, operationLabel, readPage } from "../apps/web/src/audit/audit-model.ts";
import { findDestinations, jumpItems } from "../apps/web/src/app/navigation.ts";

test("audit search encodes literals, retains unsigned SQL cursors and shares server constraints", () => {
  const filters = { actor: "admin", outcome: "error", search: "  /api/nodes/?id=1&x=%_  " };
  const cursor = "18446744073709551615";
  const path = new URL(auditPath(filters, cursor), "http://localhost");
  assert.deepEqual(Object.fromEntries(path.searchParams), {
    limit: "25", before: cursor, actor: "admin", outcome: "error", search: filters.search.trim(),
  });
  assert.throws(() => auditPath(filters, "18446744073709551616"));
  assert.throws(() => auditPath({ ...filters, actor: "root" }));
  assert.throws(() => auditPath({ ...filters, search: "x".repeat(121) }));
  assert.equal(findDestinations(jumpItems(), "日志")[0].target.id, "auditWorkspace");
});

test("audit pages reject repeated cursors, malformed events and silently rounded keys", () => {
  const row = {
    id: "9007199254740993", actor: "anonymous", requestId: "request", occurredAt: "2025-09-01T00:00:00.000Z",
    outcome: "error", method: "POST", path: "/api/auth/login", status: 403,
    detail: null, remoteAddress: null, userAgent: "test",
  };
  const second = { ...row, id: "9007199254740992" };
  const page = { events: [row, second], nextBefore: second.id };
  assert.deepEqual(readPage(page, "9007199254740994"), page);
  assert.throws(() => readPage(page, row.id));
  for (const invalid of [
    null, { events: [] }, { ...page, nextBefore: row.id }, { ...page, events: [second, row] },
    { ...page, events: [row, row] }, { ...page, events: [{ ...row, id: Number(row.id) }] },
    ...[{ status: "OK" }, { occurredAt: "NaN" }, { actor: "constructor" }, { outcome: "?" }, { path: {} }].map(patch =>
      ({ events: [{ ...row, ...patch }], nextBefore: null })),
  ]) assert.throws(() => readPage(invalid));
});

test("representative audit labels distinguish preflight, activation, layout and removal", () => {
  for (const [method, path, label] of [
    ["POST", "sessions/preview", "预检 eBGP 会话"], ["POST", "sessions/apply", "应用 eBGP 会话"],
    ["POST", "nodes/core/peers", "添加 Peer"], ["PATCH", "ospf/domain/layout", "调整 OSPF 域 布局"],
    ["DELETE", "sessions/preview", "删除 eBGP 会话"], ["POST", "agent/nodes/core/upgrade", "升级 Agent"],
    ["POST", "bad/path", "接口请求"],
  ]) assert.equal(operationLabel({ method, path: "/api/" + path }), label);
});
