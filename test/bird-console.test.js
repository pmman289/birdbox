import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { explainExport, traceQueries, traceRequest, validateTraceResult } from "../apps/web/src/operations/export-trace.ts";
import { parseCommand } from "../apps/web/src/operations/bird-console.ts";
import { protocolState, daemonInfo } from "../apps/web/src/operations/presentation.ts";
import { hasWriteReceipt } from "../apps/web/src/shared/write-receipts.ts";

const cases = JSON.parse(readFileSync(new URL("../agent/testdata/bird_operations.json", import.meta.url)));

test("every operation shortcut compiles to the same command as the controller and Agent", () => {
  for (const c of cases) {
    if (!c.text) continue;
    const parsed = parseCommand(c.text);
    assert.equal(parsed.text, c.text);
    assert.equal(parsed.op, c.op);
    const { page, ...rest } = c.args;
    if (c.op === "routes" && rest.target) rest.match ??= "for";
    assert.deepEqual(parsed.args, rest);
  }
  assert.deepEqual(parseCommand("birdc show route noexport 'edge-1'.ipv6 count").args, {
    peer: "edge-1", channel: "ipv6", view: "noexport", summary: "count",
  });
});

test("shortcuts reject extraneous words, multiple commands, unknown filters and wildcards", () => {
  for (const command of [
    "disable all", "enable *", "restart 'all'", "reload in", "show route where true", "show status detail",
    "show status; restart a", "show status\nshow protocols", "show interfaces summary eth0", "configure soft timeout",
    "configure file", "configure timeout 20", "reload in x y", "show route protocol a protocol b", "debug all all",
    "show route table 'x' table y", "show route 10.0.0.1", "show route for 10.0.0.1/33", "birdc show protocols | x",
  ]) assert.throws(() => parseCommand(command), Error, command);
});

test("protocol health checks BGP and channel state, preserving administratively disabled devices", () => {
  const row = { type: "BGP", state: "up", channels: [{ state: "UP" }], info: "Established" };
  assert.equal(protocolState(row), "up");
  assert.equal(protocolState({ ...row, info: "Active" }), "attention");
  assert.equal(protocolState({ ...row, channels: [{ state: "DOWN" }] }), "attention");
  assert.equal(protocolState({ ...row, disabled: true, state: "down" }), "disabled");
  assert.equal(protocolState({ ...row, type: "RPKI", info: "Transport-Error" }), "attention");
  assert.equal(protocolState({ ...row, type: "RPKI", info: "Established" }), "up");
  assert.equal(protocolState({ ...row, type: "BGP", info: "" }), "attention");
  assert.equal(daemonInfo("BIRD 2.17.5\nRouter ID is 192.0.2.4\nDaemon is up and running").router, "192.0.2.4");
});

test("the browser requires matching operation, protocol, preview ticket and target for every control receipt", () => {
  const request = { inventoryRevision: 3, op: "enable", args: { protocol: "edge" }, previewId: "once" };
  const response = {
    inventoryRevision: 3, nodeId: "a", op: "enable", protocolName: "edge", previewId: "once", command: "enable edge",
    message: "已运行", checkedAt: new Date().toISOString(), output: "", readback: "", outcome: "verified",
  };
  const valid = data => hasWriteReceipt("/api/nodes/a/bird/control", "POST", data, null, JSON.stringify(request));
  assert.ok(valid(response));
  for (const mismatch of [{ previewId: "other" }, { nodeId: "b" }, { inventoryRevision: 4 }, { protocolName: "x" },
    { op: "disable" }, { outcome: "ok" }, { readback: null }, { checkedAt: "n/a" }]) assert.ok(!valid({ ...response, ...mismatch }));
});

test("export diagnosis uses a canonical exact prefix in the observed unicast table", () => {
  const request = traceRequest("edge-1", "2001:0db8:0044::/48");
  const channel = { name: "ipv6", table: "customer_v6", state: "UP" };
  const row = { name: "edge-1", type: "BGP", state: "up", info: "Established", channels: [channel] };
  assert.equal(request.target, "2001:db8:44::/48");
  const { queries, ready } = traceQueries(request, row);
  assert.equal(queries.length, 5);
  assert.equal(queries[0].text, "show route 2001:db8:44::/48 table customer_v6 all");
  assert.equal(queries.at(-1).text, "show route 2001:db8:44::/48 table customer_v6 exported 'edge-1'.ipv6 all");
  assert.equal(ready, true);
  assert.equal(traceQueries(request, { ...row, info: "Connect" }).ready, false);
  assert.throws(() => traceRequest("edge", "192.0.2.83/24"), /192.0.2.0/);
  assert.throws(() => traceRequest("edge", "192.0.2.0"), /掩码/);
  assert.throws(() => traceQueries(request, { ...row, channels: [] }), /单播通道/);
  assert.throws(() => traceQueries(request, { ...row, name: "unexpected" }), /不一致/);
  const result = { empty: false, output: "Table customer_v6:\n2001:db8:44::/48 unicast [inbound 12:00] * (200)" };
  validateTraceResult(result, channel.table, request.target);
  assert.throws(() => validateTraceResult(result, "master6", request.target), /不一致/);
  assert.throws(() => validateTraceResult(result, channel.table, "2001:db8:45::/48"), /目标前缀/);
  assert.throws(() => validateTraceResult({ ...result, empty: true }, channel.table, request.target), /目标前缀/);
});

test("the export explanation distinguishes peer readiness, filter rejection, alternate paths and missing evidence", () => {
  const yes = { result: { empty: false } }, no = { result: { empty: true } }, failed = { error: "unknown" };
  const base = { local: yes, preexport: yes, noexport: no, export: yes, exported: yes };
  assert.match(explainExport(true, base), /请在对端/);
  assert.match(explainExport(false, base), /邻接/);
  assert.match(explainExport(true, { ...base, local: no }), /不一致/);
  assert.match(explainExport(true, { ...base, preexport: failed }), /部分关键查询/);
  assert.match(explainExport(true, { ...base, noexport: yes }), /也有路径/);
  assert.match(explainExport(true, { ...base, exported: failed }), /未取得已导出/);
  assert.match(explainExport(true, { ...base, exported: no }), /软重载/);
  const blocked = { ...base, export: no, exported: no };
  assert.match(explainExport(true, { ...blocked, noexport: yes }), /拒绝了匹配路径/);
  assert.match(explainExport(true, { ...blocked, preexport: no }), /协议自身/);
  assert.match(explainExport(true, { ...blocked, preexport: no, local: no }), /未找到这个精确前缀/);
});
