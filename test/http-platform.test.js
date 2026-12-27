import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { AUDIT_OUTCOME_HEADER, parseAuditPageQuery } from "../packages/contracts/src/audit.js";
import { MemoryDatabase } from "../src/database.js";
import { createHttpApplication } from "../src/http/application.js";
import { AttemptWindow } from "../src/http/auth-attempts.js";
import { normalizeStaticProtocol } from "../src/bird-static.js";
import { normalizeKernelProtocol } from "../src/bird-system-protocols.js";
import { AuditWriter } from "../src/observability.js";

async function fixture(t, overrides = {}) {
  const database = new MemoryDatabase();
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test", database,
    authStore: { isAuthenticated: async token => token === "authorized" }, secureCookieSetting: false,
    mutationService: {}, agentBroker: {}, ping: async () => true, isDeploymentLocked: () => false,
    addEvent: () => {}, getEvents: () => [], ...overrides,
  });
  t.after(() => app.close());
  const headers = { host: "console.example:9000", cookie: "birdbox_session=authorized" };
  return { app, database, headers, get: url => app.inject({ method: "GET", url, headers }) };
}

test("audit queries accept exact unsigned cursors and reject ambiguous filters", () => {
  const before = "18446744073709551615";
  assert.deepEqual(parseAuditPageQuery({ before, search: " 10%_ " }), { limit: 25, before, search: "10%_" });
  for (const query of [
    null, "bad", [], { before: "18446744073709551616" }, { before: "01" }, { before: 4 },
    { limit: 0 }, { limit: "1e2" }, { limit: 101 }, { limit: ["2"] }, { actor: "unknown" },
    { outcome: "failed" }, { search: "a\nb" }, { search: "x".repeat(121) }, { offset: 1 },
  ]) assert.equal(parseAuditPageQuery(query), null, JSON.stringify(query));
});

test("the audit API serves a protected keyset page, redacts diagnostics and identifies requests", async t => {
  const { app, database, headers, get } = await fixture(t);
  const route = "/api/audit/page";
  assert.equal((await app.inject({ url: route })).statusCode, 401);
  for (const query of ["limit=1&limit=3", "before=0", "actor=x", "search=a%0Ab", "after=0"]) {
    assert.equal((await get(route + "?" + query)).statusCode, 400);
  }
  const requests = [];
  for (let i = 0; i < 3; i++) {
    const response = await app.inject({
      method: "PUT", url: "/api/unknown/" + i + "?token=not-for-audit", payload: {},
      headers: { ...headers, "user-agent": "browser Bearer not-for-audit", "x-request-id": "client-provided" },
    });
    assert.equal(response.statusCode, 404);
    requests.push(response.headers["x-request-id"]);
  }
  assert.equal(new Set(requests).size, requests.length);
  assert.ok(requests.every(id => /^[a-f\d-]{36}$/.test(id)));
  await setImmediate();
  const first = await get(route + "?search=UNKNOWN&outcome=error&actor=anonymous&limit=2");
  assert.equal(first.headers["cache-control"], "no-store");
  assert.doesNotMatch(first.body, /not-for-audit|client-provided/);
  const { events, nextBefore } = first.json();
  assert.deepEqual(events.map(event => event.requestId), [requests[2], requests[1]]);
  assert.equal(nextBefore, events[1].id);
  assert.equal(typeof nextBefore, "string");

  await database.appendAuditEvent({ ...events[0], requestId: "newer" });
  const last = (await get(route + "?before=" + nextBefore)).json();
  assert.deepEqual(last.events.map(event => event.requestId), [requests[0]]);
  assert.equal(last.nextBefore, null);
  const matching = (await get(route + "?search=" + requests[0])).json();
  assert.deepEqual(matching.events.map(event => event.path), ["/api/unknown/0"]);
  assert.equal((await get("/api/audit/events?limit=1")).json().events[0].requestId, "newer");
  assert.equal((await get("/api/audit/events?limit=1e1")).statusCode, 400);
});

test("only bounded preflight IDs are echoed, separate from the server request ID and audit", async t => {
  const service = async () => ({ status: 200, payload: { valid: true } });
  const { app, database, headers } = await fixture(t, {
    mutationService: { previewOspfDomain: service, renderOspfDomain: service },
  });
  const valid = "a1".repeat(16);
  for (const [operation, supplied, expected] of [
    ["preview", valid, valid], ["preview", "client-supplied text", undefined],
    ["preview", valid + "a", undefined], ["preview", undefined, undefined], ["render", valid, undefined],
  ]) {
    const response = await app.inject({ method: "POST", url: "/api/ospf/" + operation,
      headers: { ...headers, ...(supplied && { "x-birdbox-review-id": supplied }) }, payload: {} });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["x-birdbox-review-id"], expected);
    assert.notEqual(response.headers["x-request-id"], valid);
  }
  await setImmediate();
  assert.ok(!JSON.stringify(await database.listAuditEvents()).includes(valid));
});

test("audit classifies a rejected 2xx preflight by request ID without altering its response", async t => {
  const preview = async body => ({ status: 200, payload: {
    valid: body.pass === true, previewId: "private-preview-id",
    configs: [{ config: "unpublished-draft", validation: { stderr: "private-node-diagnostic" } }],
  } });
  const { app, database, headers, get } = await fixture(t, {
    mutationService: { previewIbgpDomain: preview, previewOspfDomain: preview, previewStatic: preview },
  });
  for (const kind of ["ibgp-domains", "ospf", "statics"]) {
    for (const pass of [false, true]) {
      const response = await app.inject({ method: "POST", url: "/api/" + kind + "/preview", headers,
        payload: { pass, action: "rotate_credential", code: "COMMIT_OUTCOME_UNKNOWN", token: "private-input" } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().valid, pass);
      assert.equal(response.json().configs[0].validation.stderr, "private-node-diagnostic");
      const outcome = pass ? "success" : "error";
      assert.equal(response.headers[AUDIT_OUTCOME_HEADER], outcome);
      await setImmediate();
      const requestId = response.headers["x-request-id"];
      const query = "/api/audit/page?outcome=" + outcome + "&search=" + requestId;
      const { events } = (await get(query)).json();
      assert.equal(events.length, 1);
      assert.equal(events[0].status, 200);
      assert.equal(events[0].requestId, requestId);
      assert.equal(events[0].result, pass ? undefined : "preflight_failed");
      assert.equal(events[0].action, undefined);
    }
  }
  const records = await database.listAuditEvents();
  assert.equal(records.length, 6);
  assert.doesNotMatch(JSON.stringify(records), /private-|unpublished|rotate_credential|COMMIT_OUTCOME_UNKNOWN/);
  assert.equal((await get("/api/audit/page")).headers[AUDIT_OUTCOME_HEADER], undefined);
});

test("audit distinguishes committed, unknown, rolled-back and ordinary failures without diagnostic text", async t => {
  const codes = [
    ["DEPLOYMENT_CLEANUP_PENDING", "cleanup_pending", { applied: true }],
    ["COMMIT_OUTCOME_UNKNOWN", "commit_unknown"],
    ["AUTH_COMMIT_OUTCOME_UNKNOWN", "commit_unknown"],
    ["NODE_UNAVAILABLE", "rolled_back", { rollback: { attempted: true, succeeded: true } }],
    ["NODE_UNAVAILABLE", "rollback_pending", { rollback: { attempted: true, succeeded: false } }],
    ["CUSTOM_CODE_UNFIT_FOR_AUDIT", undefined],
  ];
  let index = 0;
  const failed = async () => {
    const [code, , deployment] = codes[index++];
    throw Object.assign(new Error("private-failure-contents"), { status: 503, code, deployment });
  };
  t.mock.method(console, "error", () => {});
  const { app, database, headers } = await fixture(t, {
    mutationService: { createOspfDomain: failed },
    authStore: { isAuthenticated: async () => true, changePassword: failed },
  });
  for (const [code, result] of codes) {
    const url = code.startsWith("AUTH_") ? "/api/auth/password" : "/api/ospf";
    const response = await app.inject({ method: "POST", url, headers, payload: { password: "private-input" } });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, code);
    assert.equal(response.headers[AUDIT_OUTCOME_HEADER], "error");
    await setImmediate();
    const [record] = await database.listAuditEvents(1);
    assert.equal(record.requestId, response.headers["x-request-id"]);
    assert.equal(record.outcome, "error");
    assert.equal(record.result, result);
    assert.equal(record.detail, "HTTP 503");
  }
  assert.doesNotMatch(JSON.stringify(await database.listAuditEvents()), /private-|CUSTOM_CODE_UNFIT_FOR_AUDIT/);
});

test("audit stores only allowlisted action flags on overloaded endpoints, never the body or query", async t => {
  const saved = async () => ({ status: 200, payload: { ok: true, script: "private-output", action: "ignored" } });
  const { app, database, headers } = await fixture(t, {
    mutationService: {
      createNodeSetupScript: saved, createOspfDomain: saved, updateOspfDomain: saved,
      previewSourcePolicy: saved, updateNode: saved, deleteNode: saved,
    },
    agentBroker: { currentRegistration: () => null, startBatchUpgrade: () => ({}) },
  });
  for (const [method, path, payload, action] of [
    ["POST", "nodes/setup-script", {}, "setup_script"],
    ["POST", "nodes/setup-script", { rotateCredential: true }, "rotate_credential"],
    ["POST", "nodes/setup-script", { rotateCredential: "true" }, "setup_script"],
    ["POST", "nodes/setup-script", { transport: "ssh", rotateCredential: true }, "setup_script"],
    ["POST", "ospf", { mode: "draft" }, "save_ospf_draft"],
    ["PUT", "ospf/core", { mode: "draft" }, "save_ospf_draft"],
    ["POST", "ospf", {}, "apply_ospf"],
    ["PUT", "ospf/core", { mode: "apply" }, "apply_ospf"],
    ["POST", "source-policies/preview", { mode: "plan" }, "source_policy_plan"],
    ["PUT", "nodes/core", { resync: true }, "resync_node"],
    ["DELETE", "nodes/core?force=true&token=private-query", {}, "force_delete_node"],
    ["DELETE", "nodes/core", { force: true }, undefined],
  ]) {
    const response = await app.inject({ method, url: "/api/" + path, headers,
      payload: { ...payload, result: "preflight_failed", action: "private-action", password: "private-input" } });
    assert.equal(response.statusCode, 200);
    await setImmediate();
    const [record] = await database.listAuditEvents(1);
    assert.equal(record.action, action, path);
    assert.equal(record.result, undefined);
    assert.equal(record.outcome, "success");
  }
  const job = await app.inject({ method: "POST", url: "/api/agent/upgrades/batch", headers,
    payload: { nodes: [{ nodeId: "core" }] } });
  assert.equal(job.statusCode, 202);
  await setImmediate();
  const records = await database.listAuditEvents();
  assert.equal(records[0].result, "accepted");
  assert.doesNotMatch(JSON.stringify(records), /private-|\?|preflight_failed/);
});

test("a request rejected before authentication does not claim an action or retain the proposed inputs", async t => {
  const { app, database } = await fixture(t);
  const response = await app.inject({
    method: "POST", url: "/api/ospf?token=private-query", payload: { mode: "draft", password: "private-input" },
  });
  assert.equal(response.statusCode, 401);
  assert.equal(response.headers[AUDIT_OUTCOME_HEADER], "error");
  await setImmediate();
  const [record] = await database.listAuditEvents();
  assert.equal(record.actor, "anonymous");
  assert.equal(record.status, 401);
  assert.equal(record.action, undefined);
  assert.equal(record.result, undefined);
  assert.equal(record.path, "/api/ospf");
  assert.doesNotMatch(JSON.stringify(record), /private-/);
});

test("readiness distinguishes recovery, storage failures and graceful shutdown from agent liveness", async t => {
  let recovery = "idle", stopping = false, online = true;
  const { get } = await fixture(t, {
    ping: async () => online, recoveryState: () => recovery, stopping: () => stopping,
  });
  assert.equal((await get("/api/ready")).statusCode, 200);
  for (recovery of ["pending", "failed"]) {
    assert.equal((await get("/api/health")).statusCode, 200);
    assert.equal((await get("/api/ready")).statusCode, 503);
  }
  recovery = "idle";
  stopping = true;
  assert.equal((await get("/api/ready")).statusCode, 503);
  stopping = false;
  online = false;
  assert.equal((await get("/api/ready")).statusCode, 503);
  assert.equal((await get("/api/health")).statusCode, 503);
});

test("a session control checks the latest revision and protocol identity inside the node lock", async t => {
  const session = { id: "peer", nodeId: "one", protocolName: "bgp_before", enabled: true };
  let locked = false;
  let afterLock = session;
  let checks = 0, acquisitions = 0;
  const { app, headers, database } = await fixture(t, {
    store: {
      read: async () => ({ revision: locked ? 15 : 14, sessions: [locked ? afterLock : session], nodes: [] }),
      revisionOf(state) {
        assert.ok(locked);
        checks++;
        return state.revision;
      },
    },
    withNodeOperationLock: async (nodeId, operation) => {
      assert.equal(nodeId, "one");
      acquisitions++;
      locked = true;
      try { return await operation(); } finally { locked = false; }
    },
  });
  const control = payload => app.inject({ method: "POST", url: "/api/sessions/peer/control", headers, payload });
  for (const inventoryRevision of [14, "15", null, 15.1]) {
    const stale = await control({ action: "enable", inventoryRevision });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, "STATE_CONFLICT");
  }
  assert.equal(acquisitions, 4);
  assert.equal(checks, 1, "only the integer request reaches the revision comparison");
  afterLock = { ...session, protocolName: "bgp_after" };
  const changed = await control({ action: "disable" });
  assert.equal(changed.statusCode, 409);
  assert.equal(changed.json().code, "STATE_CONFLICT");
  afterLock = { ...session, enabled: false };
  const disabled = await control({ action: "enable" });
  assert.equal(disabled.statusCode, 409);
  assert.match(disabled.json().error, /配置已停用/);
  await setImmediate();
  const latest = await database.listAuditEvents(2);
  assert.deepEqual(latest.map(item => [item.action, item.outcome]), [["enable_session", "error"], ["disable_session", "error"]]);
});

test("JSON parsing, query validation and origin checks precede application actions", async t => {
  let calls = 0;
  const { app, headers, get } = await fixture(t, {
    mutationService: { createPeer: async () => { calls++; return { status: 201, payload: { ok: true } }; } },
  });
  const post = (payload, extra) => app.inject({
    method: "POST", url: "/api/nodes/one/peers", payload,
    headers: { ...headers, "content-type": "application/json", ...extra },
  });
  for (const body of [
    "[1]", '{"level":1e1000}', '{"nested":{"__proto__":{}}}', '{"constructor":{"prototype":{}}}',
    '{"child":' + "[".repeat(65) + "]".repeat(65) + "}",
  ]) assert.equal((await post(body)).statusCode, 400);
  assert.equal((await post(JSON.stringify({ data: "x".repeat(132000) }))).statusCode, 413);
  assert.equal((await get("/api/dashboard?nodeId=a&nodeId=b")).statusCode, 400);
  for (const origin of ["null", "https://console.example", "https://console.example:9000/path", "ftp://console.example:9000"]) {
    assert.equal((await post({}, { origin })).statusCode, 403);
  }
  assert.equal((await post({}, { "sec-fetch-site": "cross-site" })).statusCode, 403);
  assert.equal(calls, 0);
  assert.equal((await post({}, { origin: "https://console.example:9000" })).statusCode, 201);
  assert.equal(calls, 1);
});

test("bulk editing accepts normalized Static previews, large Defines and domain drafts only on the intended routes", async t => {
  let commits = 0;
  const commit = async () => ({ status: 200, payload: { commits: ++commits } });
  const { app, headers } = await fixture(t, {
    mutationService: {
      previewStatic: async raw => ({ status: 200, payload: { resource: normalizeStaticProtocol(raw) } }),
      createStatic: commit, updateStatic: commit, createPolicy: commit, updatePolicy: commit,
      previewDefine: commit, previewOspfDomain: commit, updateOspfDomain: commit, renderOspfDomain: commit,
      createIbgpDomain: commit, previewIbgpDomain: commit, previewSession: commit, applySession: commit,
    },
  });
  const raw = {
    id: "large_routes", name: "large_static", nodeId: "node_a", family: "ipv4",
    routes: Array.from({ length: 1024 }, (_, i) => ({ prefix: "10.0." + Math.floor(i / 256) + "." + i % 256 + "/32" })),
  };
  const preview = await app.inject({ method: "POST", url: "/api/statics/preview", headers, payload: raw });
  assert.equal(preview.statusCode, 200);
  const payload = preview.json().resource;
  assert.equal(payload.routes.length, 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 128 * 1024);
  const paths = [
    "/api/statics", "/api/statics/large_routes", "/api/defines", "/api/defines/preview", "/api/defines/large_routes",
    "/api/ospf/preview", "/api/ospf/render", "/api/ospf/large_routes", "/api/ibgp-domains/preview", "/api/ibgp-domains",
    "/api/sessions/preview", "/api/sessions/apply",
  ];
  for (const url of paths) {
    const method = url.endsWith("/large_routes") ? "PUT" : "POST";
    const result = await app.inject({ method, url, headers, payload });
    assert.equal(result.statusCode, 200, url);
  }
  assert.equal((await app.inject({ method: "POST", url: "/api/statics", payload })).statusCode, 401);
  const oversized = { oversized: "x".repeat(4 * 1024 * 1024) };
  assert.equal((await app.inject({ method: "POST", url: "/api/statics", headers, payload: oversized })).statusCode, 413);
  assert.equal(commits, paths.length);
});

test("legacy import and export policies can be submitted after per-family normalization", async t => {
  const policy = { mode: "custom", inlineFilterSource: "# " + "a".repeat(24 * 1024) + "\naccept;" };
  const input = { id: "kernel", name: "test_kernel", importPolicy: policy, exportPolicy: policy };
  const { app, headers } = await fixture(t, {
    mutationService: {
      previewSystemProtocol: async (_kind, body) => ({ status: 200, payload: { resource: normalizeKernelProtocol(body) } }),
      createKernel: async body => ({ status: 201, payload: { resource: normalizeKernelProtocol(body) } }),
      createPipe: async () => ({ status: 201, payload: { ok: true } }),
    },
  });
  const post = (url, payload) => app.inject({ method: "POST", url, headers, payload });
  const preview = await post("/api/kernels/preview", input);
  assert.equal(preview.statusCode, 200);
  const resource = preview.json().resource;
  assert.ok(Buffer.byteLength(JSON.stringify(resource)) > 128 * 1024);
  assert.equal((await post("/api/kernels", resource)).statusCode, 201);
  const translated = { ...policy, inlineFilterSource: "# " + "注".repeat(24 * 1024) + "\naccept;" };
  assert.equal((await post("/api/pipes", { importPolicy: translated, exportPolicy: translated })).statusCode, 201);
});

test("a metadata probe does not use a limited setup script download", async t => {
  let consumed = 0;
  const { app } = await fixture(t, { mutationService: { getNodeSetupScript: async () => { consumed++; return "sample"; } } });
  const url = "/api/nodes/setup-script/" + "a".repeat(32);
  const probe = await app.inject({ method: "HEAD", url });
  assert.equal(probe.statusCode, 405);
  assert.equal(probe.headers.allow, "GET");
  assert.equal(probe.body.length, 0);
  assert.equal(consumed, 0);
  const download = await app.inject({ url });
  assert.equal(download.statusCode, 200);
  assert.equal(download.body, "sample");
  assert.equal(consumed, 1);
});

test("concurrent reservations survive a different successful login and expire independently", () => {
  const attempts = new AttemptWindow();
  const pending = attempts.reserve("a", 500);
  const failed = attempts.reserve("a", 501);
  failed.finish("failure");
  attempts.reserve("a", 502).finish("success");
  for (let i = 0; i < 4; i++) attempts.reserve("a", 510 + i).finish("failure");
  assert.equal(attempts.reserve("a", 550).retryAfter, 300);
  pending.finish("cancel");
  attempts.reserve("a", 570).finish("failure");
  assert.equal(attempts.reserve("a", 300509).retryAfter, 1);
  assert.equal(attempts.reserve("a", 300510).retryAfter, undefined);
  assert.equal(attempts.reserve("b", 300510).retryAfter, undefined);
});

test("setup, login and password checks reserve separate quotas and report retry time", async t => {
  const { app, headers } = await fixture(t, {
    setupToken: "fixture",
    authStore: {
      isAuthenticated: async token => token === "authorized",
      login: async () => null,
      changePassword: async () => { throw Object.assign(new Error("invalid"), { code: "CURRENT_PASSWORD_INVALID", status: 403 }); },
    },
  });
  for (const [name, status] of [["setup", 403], ["login", 401], ["password", 403]]) {
    const post = () => app.inject({ method: "POST", url: "/api/auth/" + name, headers, payload: {} });
    for (let i = 0; i < 5; i++) assert.equal((await post()).statusCode, status);
    const denied = await post();
    assert.equal(denied.statusCode, 429);
    assert.ok(Number(denied.headers["retry-after"]) > 0);
  }
});

test("audit backpressure is bounded, flushable and observable after a failed write", async t => {
  const gate = Promise.withResolvers();
  const errors = [];
  t.mock.method(console, "error", entry => errors.push(entry));
  let calls = 0;
  const writer = new AuditWriter({
    async appendAuditEvent() {
      calls++;
      if (calls === 1) await gate.promise;
      if (calls === 2) throw new Error("database unavailable");
    },
  });
  const item = { path: "/api/auth/logout", actor: "admin", method: "POST", outcome: "success", status: 200 };
  for (let i = 0; i < 2050; i++) writer.record({ ...item, requestId: String(i) });
  assert.deepEqual(writer.stats(), { pending: 2048, dropped: 2, failed: 0 });
  gate.resolve();
  await writer.flush();
  assert.deepEqual(writer.stats(), { pending: 0, dropped: 2, failed: 1 });
  assert.equal(calls, 2048);
  assert.equal(errors.length, 2);
  writer.record({ ...item, requestId: "restored" });
  await writer.flush();
  assert.equal(calls, 2049);
});

test("readiness rechecks shutdown and recovery after an in-flight storage probe", async t => {
  for (const transition of ["stopping", "pending", "failed"]) {
    let state = "idle";
    const { get } = await fixture(t, {
      ping: async () => { state = transition; return true; },
      stopping: () => state === "stopping",
      recoveryState: () => state === "stopping" ? "idle" : state,
    });
    const response = await get("/api/ready");
    assert.equal(response.statusCode, 503, transition);
    assert.deepEqual(response.json(), { status: "unavailable" });
  }
});

test("audit scopes previews by exact node and resource, safely grouping only identical candidates", async t => {
  const { app, get, headers } = await fixture(t, {
    mutationService: { previewStatic: async body => ({ status: 200, payload: {
      valid: true, candidateHash: "private-configuration-" + body.variant, inventoryRevision: 2,
      resource: { id: "demo_static4", nodeIds: [body.nodeId] }, configs: [{ nodeId: body.nodeId, config: "unpublished" }],
    } }) },
  });
  const post = (nodeId, variant, trigger) => app.inject({
    method: "POST", url: "/api/statics/preview", headers: { ...headers, "x-birdbox-preview-trigger": trigger },
    payload: { nodeId, variant, secret: "unpublished" },
  });
  for (const args of [["edge", "a", "auto"], ["edge", "a", "auto"], ["edge_1", "a", "auto"], ["edge", "b", "manual"]]) {
    assert.equal((await post(...args)).statusCode, 200);
  }
  await setImmediate();
  const exact = async q => (await get("/api/audit/page?" + new URLSearchParams(q))).json().events;
  const entries = await exact({ search: "预检 Static", nodeId: "edge", objectId: "demo_static4" });
  assert.deepEqual(entries, await exact({ search: "statics/preview", nodeId: "edge" }));
  assert.equal(entries.length, 3);
  assert.equal(entries[0].stage, "manual_preview");
  assert.ok(entries[0].previewGroup);
  assert.notEqual(entries[0].previewGroup, entries[1].previewGroup);
  assert.equal(entries[1].previewGroup, entries[2].previewGroup);
  assert.equal((await exact({ stage: "auto_preview", nodeId: "edge" })).length, 2);
  assert.deepEqual(await exact({ objectId: "demo_static" }), []);
  assert.doesNotMatch(JSON.stringify(entries), /private-configuration|unpublished/);
});


test("retirement handoff is private, exact, durable and cannot confirm a replacement node by mistake", async t => {
  const { app, database, headers, get } = await fixture(t);
  const requestId = "00000000-0000-4000-8000-000000001234";
  await database.createState("inventory_retirements", [{
    requestId, nodeId: "old", transport: "agent", deploymentMode: "include", managedConfig: "manual",
    openWrt: false, recordedAt: new Date().toISOString(), checkedAt: null, token: "unpublished",
  }]);
  const path = "/api/retirements";
  assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 401);
  const before = await get(path + "?nodeId=old");
  assert.equal(before.statusCode, 200);
  assert.doesNotMatch(before.body, /unpublished|token/);
  assert.equal(before.json().entries[0].checkedAt, null);
  assert.deepEqual((await get(path + "?nodeId=old_1")).json().entries, []);
  const confirm = (nodeId, confirmed) => app.inject({
    method: "POST", url: path + "/" + requestId + "/confirm", headers, payload: { nodeId, confirmed },
  });
  assert.equal((await confirm("old", false)).statusCode, 400);
  assert.equal((await confirm("new", true)).statusCode, 404);
  const result = await confirm("old", true);
  assert.equal(result.statusCode, 200);
  const { entry } = result.json();
  assert.equal(entry.managedConfig, "manual");
  assert.ok(entry.checkedAt);
  assert.deepEqual((await get(path + "?requestId=" + requestId)).json().entries, [entry]);
  await setImmediate();
  const audit = (await get("/api/audit/page?nodeId=old&outcome=success")).json().events;
  assert.equal(audit[0].path, path + "/" + requestId + "/confirm");
  assert.equal(audit[0].objectId, "old");
});
