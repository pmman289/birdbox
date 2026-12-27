import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { birdQueries, birdControls } from "../packages/contracts/src/bird-operations.ts";
import { birdCommand } from "../src/bird-operation-command.ts";
import { readBirdAck, readBirdResult } from "../src/bird-operation-output.ts";
import { AGENT_METHODS, incompatibleTask, isBackgroundMethod } from "../src/agent-protocol.ts";
import { withNodeConnections, configureManagedSsh } from "../src/node-executor.ts";
import { normalizeNode } from "../src/bird-normalize-common.ts";
import { runBirdOperation } from "../src/bird-operation-transport.ts";
import { setupResourceApi } from "./helpers/resource-api.js";

const cases = JSON.parse(readFileSync(new URL("../agent/testdata/bird_operations.json", import.meta.url)));
const api = "/api/nodes/one/bird";
const hello = "0001 BIRD 2.17.5 ready.\n";
const ok = stdout => ({ ok: true, stdout, stderr: "" });
const bodyFor = (op, args = { protocol: "Transit_A" }) => ({ inventoryRevision: 1, op, args });
const status = hello + "1000-BIRD 2.17.5\n1011-Router ID is 192.0.2.3\n     Hostname is core\n     Last reboot on 2026-12-20\n0013 Daemon is up and running";
const details = hello + "2002-Name Proto Table State Since Info\n1002-Transit_A BGP --- up 2026-12-20 12:34:56  Established\n1006-  Channel ipv4\n         State:     UP\n         Table:   master4\n         Routes: 3 imported, 4 filtered, 8 exported, 2 preferred";
const daemon = hello + "0003-Daemon is up and running";
const reply = (op, text, args = {}) => readBirdResult("one", 1, birdCommand(op, args), ok(text));

test("controller and Agent compile the same structured catalog, including negative cases", () => {
  const covered = new Set();
  for (const c of cases) {
    if (!c.text) assert.throws(() => birdCommand(c.op, c.args), { status: 400 }, JSON.stringify(c));
    else {
      assert.equal(birdCommand(c.op, c.args).text, c.text);
      covered.add(c.op);
    }
  }
  assert.deepEqual(covered, new Set([...Object.keys(birdQueries), ...Object.keys(birdControls)]));
  for (const method of ["bird.control", "bird.query", "bird.compare", "bird.repair"]) {
    assert.ok(AGENT_METHODS.has(method));
    assert.equal(isBackgroundMethod(method), method === "bird.query" || method === "bird.compare");
    assert.match(incompatibleTask({ capabilities: [], agentVersion: "legacy" }, method, 100), /升级/);
    assert.equal(incompatibleTask({ capabilities: [method], agentVersion: "test" }, method, 100), null);
  }
});

test("SSH transport quotes symbols and all generated operations are valid shell syntax", async () => {
  const node = normalizeNode({ id: "edge", name: "edge", routerId: "192.0.2.8", deploymentMode: "include", transport: "ssh", sshHost: "example.invalid", sshUser: "birdbox" });
  const calls = [];
  await withNodeConnections(async () => {
    configureManagedSsh({ identityFile: "/fixture/identity", knownHostsFile: "/fixture/known_hosts" });
    for (const c of cases.filter(c => c.text)) {
      const guard = ["configure", "configure-soft", "service-start", "service-restart"].includes(c.op)
        ? { stamp: "2".repeat(64), expected: [{ name: "main", sha256: "1".repeat(64) }] } : undefined;
      const binding = c.op.startsWith("service-") && c.op !== "service-status" ? "systemd/bird.service" : undefined;
      assert.equal((await runBirdOperation(node, c.op, c.args, undefined, { disk: guard, binding })).ok, true);
    }
    await assert.rejects(runBirdOperation(node, "service-stop", {}), { status: 409 });
    await assert.rejects(runBirdOperation(node, "service-stop", {}, undefined, { binding: "other" }), { status: 409 });
    await assert.rejects(runBirdOperation(node, "configure", {}), { status: 409 });
    await assert.rejects(runBirdOperation(node, "routes", { table: "not valid" }), { status: 400 });
  }, async (exe, args) => {
    assert.equal(exe, "ssh");
    const command = args.at(-1);
    calls.push(command);
    execFileSync("sh", ["-n"], { input: command });
    return ok("");
  });
  assert.equal(calls.length, cases.filter(c => c.text).length);
  assert.ok(calls.some(cmd => cmd.includes("birdbox.lock") && cmd.includes("reload in Transit_A")));
  assert.ok(calls.some(cmd => cmd.includes("offset='200'") && cmd.includes("limit='100'")));
  assert.ok(calls.some(cmd => cmd.includes("inbound-core") && cmd.includes(`'"'"'`)));
});

test("verbose and repeated continuation rows parse every protocol and channel", () => {
  const view = reply("details", details + "\n1002-OSPF_EDGE OSPF master4 up 12:34:56 Running");
  assert.deepEqual(view.protocols.map(p => p.name), ["Transit_A", "OSPF_EDGE"]);
  assert.equal(view.protocols[0].info, "Established");
  assert.deepEqual(view.protocols[0].channels, [{ name: "ipv4", state: "UP", table: "master4", imported: 3, filtered: 4, exported: 8 }]);
  const list = reply("protocols", hello + "1002-Device01 Device --- up 06:25:12\n     manual-pipe Pipe master6 down 00:00 Disabled");
  assert.equal(list.protocols.length, 2);
  assert.equal(list.protocols[1].disabled, true);
  assert.throws(() => reply("details", details, { protocol: "wrong" }), { code: "BIRD_PROTOCOL_MISMATCH" });
  assert.throws(() => reply("details", "unknown output"), { code: "BIRD_REPLY_INCOMPLETE" });
  assert.throws(() => reply("status", status.replace("2.17.5", "3.0.0")), { code: "BIRD_VERSION_MISMATCH" });
  assert.equal(reply("symbols", hello + "1010-master4    routing table\n     core-v6    routing table").symbols[1].name, "core-v6");
  assert.doesNotMatch(reply("logs", 'password "private"\nauthorization: Bearer secret-token').output, /private|secret-token/);
});

test("partial and contradictory protocol or route responses cannot be mistaken for a healthy snapshot", () => {
  const annotation = "\n1006-  Message: upstream BGP up 13:27 Established\n       Description: local Device down 11:29";
  assert.deepEqual(reply("details", details + annotation).protocols.map(p => p.name), ["Transit_A"]);
  const incomplete = { code: "BIRD_REPLY_INCOMPLETE" };
  assert.throws(() => reply("details", details + "\n1002-malformed"), incomplete);
  assert.throws(() => reply("details", details + "\n1002-Transit_A BGP --- down 12:04"), incomplete);
  assert.throws(() => reply("protocols", hello + "1002-app1 Device --- up 06:25:12\n     ill-formed"), incomplete);
  assert.throws(() => reply("routes", hello + "1007-Table master4:", { table: "master6" }), incomplete);
  assert.throws(() => reply("routes", hello + "1007-0 of 1 routes for 1 networks in table master4", { table: "main4", summary: "count" }), incomplete);
  assert.throws(() => reply("routes", hello + "1007-192.0.2.0/24 unicast [in4 11:11]\n??? <?<too-long>"), incomplete);
  assert.throws(() => readBirdResult("one", 1, birdCommand("details"), { ...ok(""), stderr: "no status" }), incomplete);
});

test("route misses, stopped readers, syntax failures and ignored writes remain distinct", () => {
  const input = birdCommand("routes", { target: "192.0.2.1", table: "master4" });
  const noRoute = { ok: false, stdout: "Network not found", code: 1, stderr: "" };
  assert.equal(readBirdResult("one", 1, input, noRoute).empty, true);
  assert.throws(() => readBirdResult("one", 1, input, { ...noRoute, stderr: "socket error" }), { status: 502 });
  assert.throws(() => readBirdResult("one", 1, input, { ...noRoute, code: "AGENT_TIMEOUT" }), { status: 504 });
  const next = reply("routes", "---BIRDBOX-ROUTE-PAGED---\nBIRD 2.17 ready.\n192.0.2.0/24\n---BIRDBOX-ROUTE-TRUNCATED---", { page: "3" });
  assert.equal(next.page, 3);
  assert.equal(next.truncated, true);
  assert.equal(next.output, "192.0.2.0/24");
  const reload = birdCommand("reload-in", { protocol: "Transit_A" });
  assert.throws(() => readBirdAck(reload, ok(hello + "8006-Transit_A: reload failed")), { code: "BIRD_COMMAND_REJECTED" });
  for (const output of ["", hello, "0015-Transit_B: reloading", "0008-Transit_B: already disabled"]) {
    assert.throws(() => readBirdAck(reload, ok(output)), { code: "BIRD_ACK_MISSING" });
  }
  for (const op of ["reload", "reload-in", "reload-out", "restart"]) {
    assert.throws(() => readBirdAck(birdCommand(op, { protocol: "Transit_A" }), ok(hello + "0008-Transit_A: already disabled")), { code: "BIRD_NOT_APPLIED" });
  }
  assert.throws(() => readBirdAck(birdCommand("configure-undo"), ok("0019 Nothing to do")), { code: "BIRD_NOT_APPLIED" });
  assert.throws(() => readBirdAck(birdCommand("configure", { timeout: "60" }), ok("0003 Reconfigured")), { code: "BIRD_ACK_MISSING" });
});

async function fixture(t, options) {
  const h = await setupResourceApi(t, options);
  h.outputs.set("one:bird.compare", "match\nincluded\n" + "3".repeat(64));
  const outputs = {
    status, "config-status": daemon, "config-check": hello + "0020 Configuration OK",
    protocols: details, details, "disk-check": "",
    "service-status": "Manager=systemd\nUnit=bird.service\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=481",
  };
  const respond = ({ op }) => ok(outputs[op] ?? "");
  h.failures.set("one:bird.query", respond);
  h.failures.set("two:bird.query", respond);
  h.failures.set("one:bird.control", () => ok(hello + "0015-Transit_A: reloading"));
  const preview = async request => {
    const result = await h.request("POST", api + "/control/preview", request);
    assert.equal(result.statusCode, 200, result.body);
    const { previewId, candidateHash } = result.json();
    return { ...request, previewId, candidateHash };
  };
  const apply = request => h.request("POST", api + "/control", request);
  return { ...h, outputs, preview, apply, writes: () => h.calls.filter(c => c.method === "bird.control") };
}

test("BIRD API rejects unauthenticated access, cross-class calls and raw commands before dispatch", async t => {
  const h = await fixture(t);
  for (const route of ["/query?op=status", "/control", "/control/preview"]) {
    const res = await h.app.inject({ url: api + route, method: route.startsWith("/query") ? "GET" : "POST" });
    assert.equal(res.statusCode, 401);
  }
  for (const value of ["op=disable", "op=logs&command=other", "op=__proto__", "op=constructor", "op=status&args=x"]) {
    assert.equal((await h.request("GET", api + "/query?" + value)).statusCode, 400);
  }
  for (const request of [bodyFor("status"), bodyFor("disable", { protocol: "all" }), { ...bodyFor("disable"), command: "other" }]) {
    assert.equal((await h.request("POST", api + "/control/preview", request)).statusCode, 400);
  }
  assert.equal(h.calls.length, 0);
  const res = await h.request("GET", api + "/query?op=details&protocol=Transit_A");
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().protocols[0].channels[0].filtered, 4);
  assert.equal(h.calls[0].method, "bird.query");
  assert.deepEqual(h.calls[0].params.args, { protocol: "Transit_A" });
  assert.equal("command" in h.calls[0].params, false);
});

test("runtime confirmation binds target, parameters, node identity and observed state; a ticket is single-use", async t => {
  const h = await fixture(t);
  const input = bodyFor("reload-in");
  assert.equal((await h.apply(input)).statusCode, 409);
  const confirmed = await h.preview(input);
  for (const update of [{ inventoryRevision: 2 }, { op: "reload-out" }, { args: { protocol: "other" } }, { candidateHash: "other" }]) {
    const blocked = await h.apply({ ...confirmed, ...update });
    assert.equal(blocked.statusCode, 409, blocked.body);
  }
  assert.equal((await h.request("POST", "/api/nodes/two/bird/control", confirmed)).statusCode, 409);
  h.outputs.details = details.replace("12:34:56", "12:35:42");
  assert.equal((await h.apply(confirmed)).statusCode, 409);
  h.outputs.details = details.replace("3 imported", "33 imported");
  assert.equal(h.writes().length, 0);
  const result = await h.apply(confirmed);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().outcome, "accepted");
  assert.match(result.json().readback, /33 imported/);
  assert.equal((await h.apply(confirmed)).statusCode, 409);
  assert.equal(h.writes().length, 1);
  assert.deepEqual(h.writes()[0].params.args, input.args);
  assert.equal(h.store.revisionOf(await h.store.read()), 1);
});

test("node lock, recovery gate, timeout and missing readback never duplicate an action", async t => {
  const h = await fixture(t);
  const confirmed = await h.preview(bodyFor("reload"));
  await h.coordinator.withRuntimeLock("one", async () => assert.equal((await h.apply(confirmed)).statusCode, 409));
  h.coordinator.recoveryState = "pending";
  assert.equal((await h.apply(confirmed)).statusCode, 503);
  h.coordinator.recoveryState = "idle";
  h.failures.set("one:bird.control", { ok: false, code: "TIMEOUT", stdout: "", stderr: "" });
  assert.equal((await h.apply(confirmed)).statusCode, 504);
  assert.equal((await h.apply(confirmed)).statusCode, 409);
  const next = await h.preview(bodyFor("restart"));
  h.failures.set("one:bird.control", () => {
    h.outputs.details = "";
    return ok(hello + "0012-Transit_A: restarted");
  });
  const result = await h.apply(next);
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().outcome, "unverified");
  assert.equal(h.writes().length, 2);
});

test("service rescue works without a running socket, checks disk syntax and verifies the restarted daemon", async t => {
  const h = await fixture(t);
  h.outputs.status = "";
  h.outputs["service-status"] = h.outputs["service-status"].replace("=active", "=inactive");
  const request = await h.preview(bodyFor("service-start", {}));
  assert.deepEqual(h.calls.map(c => c.params.op ?? c.method), ["service-status", "disk-check", "bird.compare"]);
  h.failures.set("one:bird.control", () => {
    h.outputs.status = status;
    h.outputs["service-status"] = h.outputs["service-status"].replace("=inactive", "=active");
    return ok("");
  });
  const res = await h.apply(request);
  assert.equal(res.json().outcome, "verified", res.body);
  assert.match(res.json().readback, /Router ID is/);
});

test("an unconfirmed configuration prevents accidental reload or shutdown, including at submit time", async t => {
  const h = await fixture(t);
  const reload = await h.preview(bodyFor("configure", { timeout: "120" }));
  const restart = await h.preview(bodyFor("service-restart", {}));
  const pending = seconds => daemon + "\n0022-Configuration unconfirmed, undo in " + seconds + " s";
  h.outputs["config-status"] = pending("119.2");
  for (const op of ["configure", "configure-soft", "graceful-restart", "down", "service-restart", "service-stop"]) {
    const res = await h.request("POST", api + "/control/preview", bodyFor(op, {}));
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.body, /BIRD_CONFIG_BUSY/);
  }
  for (const ticket of [reload, restart]) assert.equal((await h.apply(ticket)).statusCode, 409);
  assert.equal(h.writes().length, 0);
  const confirm = await h.preview(bodyFor("configure-confirm", {}));
  h.outputs["config-status"] = pending("94.0");
  h.failures.set("one:bird.control", () => {
    h.outputs["config-status"] = daemon;
    return ok(hello + "0018 Reconfiguration confirmed");
  });
  const res = await h.apply(confirm);
  assert.equal(res.json().outcome, "verified", res.body);
  assert.equal(h.writes().length, 1);
  assert.equal((await h.request("POST", api + "/control/preview", bodyFor("configure-confirm", {}))).statusCode, 409);
});

test("normal and graceful shutdown require their own acknowledgement and cannot claim that a service stayed stopped", async t => {
  const h = await fixture(t);
  for (const [op, code, wrong] of [["down", "0007", "0025"], ["graceful-restart", "0025", "0007"]]) {
    h.failures.set("one:bird.control", () => ok(hello + code + " Shutdown requested"));
    assert.throws(() => readBirdAck(birdCommand(op), ok(hello + wrong + " Shutdown requested")), { code: "BIRD_ACK_MISSING" });
    const ticket = await h.preview(bodyFor(op, {}));
    const closed = await h.apply(ticket);
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().outcome, "accepted");
    assert.equal((await h.apply(ticket)).statusCode, 409);
  }
  assert.equal(h.writes().length, 2);
  assert.ok(h.calls.every(call => !String(call.params.op).startsWith("service-")));
});

test("rescue of an unresponsive daemon discloses missing status and rechecks it before acting", async t => {
  const h = await fixture(t);
  h.outputs["config-status"] = "";
  const request = bodyFor("service-restart", {});
  const res = await h.request("POST", api + "/control/preview", request);
  assert.match(res.json().before, /未取得运行配置状态/);
  const { candidateHash, previewId } = res.json();
  h.outputs["config-status"] = daemon;
  assert.equal((await h.apply({ ...request, candidateHash, previewId })).statusCode, 409);
  assert.equal(h.writes().length, 0);
});


test("verbose routing pages preserve non-IP networks and distinguish empty pages from errors", () => {
  const raw = "---BIRDBOX-ROUTE-PAGED---\n" + hello + "     Table labels:\n     100                  unicast [edge 12:00]\n     \tdev uplink\n                          blackhole [fallback 10:00]\n---BIRDBOX-ROUTE-TRUNCATED---";
  const page = reply("routes", raw, { table: "labels", page: "2" });
  assert.equal(page.output, "Table labels:\n100                  unicast [edge 12:00]\n\tdev uplink\n                     blackhole [fallback 10:00]");
  assert.equal(page.truncated, true);
  assert.equal(page.empty, false);
  assert.equal(reply("routes", hello).empty, true);
  assert.equal(reply("routes", hello + "1007-Table master6:").empty, true);
  assert.equal(reply("routes", hello + "1007-0 of 121 routes for 101 networks in table master4", { summary: "count" }).empty, false);
  assert.throws(() => reply("routes", hello, { summary: "count" }), { code: "BIRD_REPLY_INCOMPLETE" });
  assert.throws(() => reply("routes", hello + "8004 Stopped due to reconfiguration"), { code: "BIRD_COMMAND_REJECTED" });
  for (const malformed of [hello + "1007-unknown", "---BIRDBOX-ROUTE-PAGED---", hello + "---BIRDBOX-ROUTE-TRUNCATED---"]) {
    assert.throws(() => reply("routes", malformed), { code: "BIRD_REPLY_INCOMPLETE" });
  }
  assert.equal(reply("routes", hello + "8001 Network not found", { match: "in", target: "10.0.0.0/8", summary: "count" }).empty, true);
});

test("validation uses only typed ROA/ASPA results and distinguishes UNKNOWN from VALID", () => {
  const args = { table: "T", asn: "64500", target: "203.0.113.0/24" };
  const path = { table: "T2", path: "123,234,345", direction: "downstream" };
  assert.match(reply("roa-check", hello + "0023 (enum 34)0", args).output, /ROA_UNKNOWN/);
  assert.match(reply("roa-check", hello + "0023 (enum 34)2", args).output, /ROA_INVALID/);
  assert.match(reply("aspa-check", hello + "0023 (enum 35)1", path).output, /ASPA_VALID/);
  for (const text of ["0023 (enum 35)1", "0023 (enum 34)4", "0023 1", "ROA_VALID", "0023 ASPA_VALID"]) {
    assert.throws(() => reply("roa-check", hello + text, args), { code: "BIRD_REPLY_INCOMPLETE" });
  }
});

test("disk-loading reviews bind the observed files, including two different states of a drifted file", async t => {
  const h = await fixture(t);
  const set = status => h.failures.set("one:bird.compare", () => ok(status));
  set("different\nincluded\n" + "1".repeat(64));
  const plan = bodyFor("configure", {});
  const res = await h.request("POST", api + "/control/preview", plan);
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.json().before, /磁盘与库存不一致/);
  assert.doesNotMatch(res.body, /1111111111111111111111111/);
  set("different\nincluded\n" + "2".repeat(64));
  const { candidateHash, previewId } = res.json();
  assert.equal((await h.apply({ ...plan, candidateHash, previewId })).statusCode, 409);
  assert.equal(h.writes().length, 0);
  const second = await h.preview(plan);
  h.failures.set("one:bird.control", () => ({ ok: false, stderr: "设备文件已变化", stdout: "", code: "BIRD_FILES_CHANGED" }));
  assert.equal((await h.apply(second)).statusCode, 409);
  assert.equal(h.writes()[0].params.guard.stamp, "2".repeat(64));
  assert.equal((await h.apply(second)).statusCode, 409);
  set("unreadable\nincluded\n" + "3".repeat(64));
  assert.equal((await h.request("POST", api + "/control/preview", plan)).statusCode, 409);
  set("match\nincluded");
  assert.equal((await h.request("POST", api + "/control/preview", plan)).statusCode, 502);
  assert.equal(h.writes().length, 1);
});

test("restart never treats the same running process, a changed service or an absent PID as proof of restart", async t => {
  const h = await fixture(t);
  for (const [from, to, outcome] of [
    ["MainPID=481", "MainPID=481", "accepted"],
    ["MainPID=481", "", "accepted"],
    ["Unit=bird.service", "Unit=bird2.service", "unverified"],
    ["MainPID=481", "MainPID=851", "verified"],
  ]) {
    const initial = h.outputs["service-status"];
    const request = await h.preview(bodyFor("service-restart", {}));
    h.failures.set("one:bird.control", () => {
      h.outputs["service-status"] = initial.replace(from, to);
      return ok("");
    });
    const res = await h.apply(request);
    assert.equal(res.json().outcome, outcome, res.body);
    assert.equal(h.writes().at(-1).params.binding, "systemd/bird.service");
    h.outputs["service-status"] = initial;
  }
});

test("BGP and cache details override green process status, and changed channel state invalidates a review", async t => {
  const cache = "1002-RTR RPKI --- up 12:00\n1006-  Status: Transport-Error";
  assert.equal(reply("details", hello + cache).protocols[0].info, "Transport-Error");
  const h = await fixture(t);
  const request = await h.preview(bodyFor("disable"));
  h.outputs.details = details.replace("State:     UP", "State:     DOWN");
  assert.equal((await h.apply(request)).statusCode, 409);
  h.outputs.details = details + "\n1006-  BGP state: Active";
  assert.equal(reply("details", h.outputs.details).protocols[0].info, "Active");
  assert.equal((await h.apply(request)).statusCode, 409);
  assert.equal(h.writes().length, 0);
  h.outputs.details = details.replace("3 imported", "221 imported");
  h.failures.set("one:bird.control", () => ok(hello + "0009-Transit_A: disabled"));
  assert.equal((await h.apply(request)).statusCode, 200);
  assert.equal(h.writes().length, 1);
});


test("SSH service bindings cannot silently retarget a different manager or procd unit", async () => {
  const node = normalizeNode({ id: "edge", name: "edge", routerId: "192.0.2.8", deploymentMode: "include", transport: "ssh", sshHost: "example.invalid", sshUser: "birdbox" });
  const scripts = [];
  await withNodeConnections(async () => {
    configureManagedSsh({ identityFile: "/fixture/identity", knownHostsFile: "/fixture/known_hosts" });
    for (const binding of ["procd/bird", "procd/bird2", "systemd/bird.service"]) {
      await runBirdOperation(node, "service-enable", {}, undefined, { binding });
    }
    for (const binding of ["procd/bird3", "systemd/bird2.service", "systemd/bird@site.service"]) {
      await assert.rejects(runBirdOperation(node, "service-enable", {}, undefined, { binding }), { code: "BIRD_SERVICE_UNBOUND" });
    }
  }, async (_, args) => {
    const command = args.at(-1);
    scripts.push(command);
    execFileSync("sh", ["-n"], { input: command });
    return ok("");
  });
  assert.equal(scripts.length, 3);
  assert.match(scripts[0], /init=\/etc\/init\.d\/bird\n/);
  assert.doesNotMatch(scripts[0], /bird2|systemctl/);
  assert.match(scripts[1], /init=\/etc\/init\.d\/bird2\ntest ! -e \/etc\/init\.d\/bird /);
  assert.match(scripts[2], /test -d \/run\/systemd\/system/);
  assert.doesNotMatch(scripts[2], /\/etc\/init\.d/);
});


test("BIRD audit keeps action, revision, node and uncertain outcomes but no ticket, configuration or messages", async t => {
  const h = await fixture(t, { telemetry: true });
  const first = await h.preview(bodyFor("reload-in"));
  const run = await h.apply(first);
  assert.equal(run.json().outcome, "accepted");
  const later = await h.preview(bodyFor("restart", { protocol: "Transit_A", message: "private maintenance" }));
  h.failures.set("one:bird.control", () => {
    h.outputs.details = "";
    return ok(hello + "0012-Transit_A: restarted");
  });
  const uncertain = await h.apply(later);
  assert.equal(uncertain.json().outcome, "unverified");
  assert.equal(uncertain.headers["x-birdbox-audit-outcome"], "error");
  const history = await h.request("POST", "/api/bird/history/label", { revision: 1, inventoryRevision: 1, previous: null, label: "private label" });
  assert.equal(history.statusCode, 200, history.body);
  const config = await h.request("POST", api + "/config/preview", {
    action: "edit", nodeId: "one", inventoryRevision: 1, extension: {
      nodeId: "one", preamble: "ipv4 table private_table;", epilogue: "", bfdBody: "",
    },
  });
  assert.equal(config.json().valid, true, config.body);
  await new Promise(resolve => setImmediate(resolve));
  const entries = await h.database.listAuditEvents(12);
  const accepted = entries.find(e => e.result === "bird_accepted");
  assert.equal(accepted.action, "reload-in");
  assert.equal(accepted.actor, "admin");
  assert.deepEqual(accepted.nodeIds, ["one"]);
  assert.equal(accepted.protocolName, "Transit_A");
  assert.equal(accepted.outcome, "success");
  const unknown = entries.find(e => e.result === "bird_unverified");
  assert.equal(unknown.action, "restart");
  assert.equal(unknown.outcome, "error");
  assert.equal(entries.find(e => e.action === "bird_save").objectId, "revision_1");
  assert.ok(entries.find(e => e.action === "bird_edit").previewGroup);
  assert.equal(entries.length, 6);
  const serialized = JSON.stringify(entries);
  for (const value of [first, later, config.json()]) {
    assert.ok(!serialized.includes(value.previewId));
    assert.ok(!serialized.includes(value.candidateHash));
  }
  assert.doesNotMatch(serialized, /private|imported|Established|candidateHash|inventoryRevision|disable /);
});

test("disabled instances require an explicit enable instead of a restart", async t => {
  const h = await fixture(t);
  h.outputs.details = hello + "1002-Transit_A BGP --- down 12:30 Disabled";
  const preview = await h.request("POST", api + "/control/preview", bodyFor("restart"));
  assert.equal(preview.statusCode, 409, preview.body);
  assert.equal(preview.json().code, "BIRD_NOT_APPLIED");
  assert.equal(h.writes().length, 0);
  assert.equal((await h.preview(bodyFor("enable"))).op, "enable");
});
