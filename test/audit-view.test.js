import test from "node:test";
import assert from "node:assert/strict";
import { auditPath, operationLabel, readPage, resultPresentation } from "../apps/web/src/audit/audit-model.ts";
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
    ...[{ status: "OK" }, { occurredAt: "NaN" }, { actor: "constructor" }, { outcome: "?" }, { path: {} },
      { action: "constructor" }, { result: "untrusted-label" }].map(patch =>
      ({ events: [{ ...row, ...patch }], nextBefore: null })),
  ]) assert.throws(() => readPage(invalid));
});

test("audit shows action intent and operational guidance separately from the HTTP status", () => {
  for (const [action, path, label] of [
    ["setup_script", "nodes/setup-script", "生成节点准备脚本"],
    ["rotate_credential", "nodes/setup-script", "轮换 Agent 凭据并生成脚本"],
    ["save_ospf_draft", "ospf", "保存 OSPF 草稿"], ["apply_ospf", "ospf", "应用 OSPF 配置"],
    ["source_policy_plan", "source-policies/preview", "预览源地址出口计划"],
    [undefined, "source-policy-tasks/task_1/confirm", "确认已手工处理源地址规则"],
    ["enable_session", "sessions/a/control", "启动 BGP 会话"],
    ["disable_session", "sessions/a/control", "停止 BGP 会话"],
  ]) assert.equal(operationLabel({ method: "POST", path: "/api/" + path, action }), label);
  for (const [result, label, tone] of [
    ["preflight_failed", "预检未通过", "error"], ["cleanup_pending", "已提交待清理", "warning"],
    ["commit_unknown", "提交结果未知", "warning"], ["rolled_back", "失败已回滚", "error"],
    ["rollback_pending", "回滚未完成", "warning"], ["accepted", "已受理", "accepted"],
  ]) {
    const display = resultPresentation({ result, outcome: result === "accepted" ? "success" : "error" });
    assert.equal(display.label, label);
    assert.equal(display.tone, tone);
    assert.ok(display.guidance);
    if (result === "cleanup_pending" || result === "commit_unknown") assert.match(display.guidance, /避免重复提交/);
  }
  assert.equal(resultPresentation({ outcome: "success" }).label, "成功");
  assert.equal(resultPresentation({ outcome: "error" }).label, "失败");
});

test("representative audit labels distinguish preflight, activation, layout and removal", () => {
  for (const [method, path, label] of [
    ["POST", "sessions/preview", "预检 eBGP 会话"], ["POST", "sessions/apply", "应用 eBGP 会话"],
    ["POST", "nodes/core/peers", "添加 Peer"], ["PATCH", "ospf/domain/layout", "调整 OSPF 域 布局"],
    ["DELETE", "sessions/preview", "删除 eBGP 会话"], ["POST", "agent/nodes/core/upgrade", "升级 Agent"],
    ["POST", "bad/path", "接口请求"],
  ]) assert.equal(operationLabel({ method, path: "/api/" + path }), label);
});
