import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { MemoryDatabase } from "../src/database.js";
import { AgentBroker } from "../src/agent-broker.js";
import { createHttpApplication } from "../src/http/application.js";
import { MetricsRegistry } from "../src/observability.js";

test("MemoryDatabase keeps a bounded persistent-style audit stream", async () => {
  const database = new MemoryDatabase();
  await database.appendAuditEvent({
    occurredAt: new Date().toISOString(), requestId: "req-1", actor: "admin", method: "PUT",
    path: "/api/ospf/domain", status: 200, outcome: "success", remoteAddress: "127.0.0.1",
    userAgent: "test", detail: null,
  });
  const events = await database.listAuditEvents(10);
  assert.equal(events.length, 1);
  assert.equal(events[0].path, "/api/ospf/domain");
  assert.equal(events[0].id, 1);
});

test("metrics render bounded labels and counters", () => {
  const metrics = new MetricsRegistry();
  metrics.observeRequest("GET", "/api/dashboard", 200, 25);
  metrics.observeRequest("POST", "/api/ospf/:id", 422, 100);
  const output = metrics.render();
  assert.match(output, /birdbox_http_requests_total\{method="GET",route="\/api\/dashboard",status_class="2xx"\} 1/);
  assert.match(output, /birdbox_http_requests_total\{method="POST",route="\/api\/ospf\/\:id",status_class="4xx"\} 1/);
  assert.match(output, /birdbox_http_request_duration_seconds_sum 0\.125000/);
});

test("HTTP mutations are auditable and Prometheus metrics are scrapeable", async (context) => {
  const database = new MemoryDatabase();
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test", authStore: { isAuthenticated: async () => true },
    store: { read: async () => ({ version: 28, nodes: [], peers: [], defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [], ibgpDomains: [], ospfDomains: [], ospfLayout: {} }) },
    secureCookieSetting: false, ping: async () => true, isDeploymentLocked: () => false,
    loadDashboard: async () => { throw new Error("not used"); },
    withDeploymentLock: async (operation) => operation(), withNodeOperationLock: async (_nodeId, operation) => operation(),
    mutationService: {}, addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }), getEvents: () => [], agentBroker: { stats: () => ({ pending: 0, queued: 0, lateResults: 0, timeouts: 0, failures: 0, byMethod: {} }) },
    database, metricsToken: "metrics-secret",
  });
  context.after(() => app.close());

  const mutation = await app.inject({ method: "POST", url: "/api/not-a-real-mutation", headers: { host: "localhost" } });
  assert.equal(mutation.statusCode, 404);
  const agentNoise = await app.inject({ method: "POST", url: "/api/agent/not-a-real-endpoint", headers: { host: "localhost" }, payload: {} });
  assert.equal(agentNoise.statusCode, 404);
  await new Promise((resolve) => setImmediate(resolve));
  const audit = await app.inject({ method: "GET", url: "/api/audit/events", headers: { host: "localhost" } });
  assert.equal(audit.statusCode, 200);
  assert.equal(audit.json().events[0].path, "/api/not-a-real-mutation");
  assert.equal(audit.json().events.some((event) => event.path.startsWith("/api/agent/")), false);

  const unauthorized = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(unauthorized.statusCode, 401);
  const response = await app.inject({ method: "GET", url: "/metrics", headers: { authorization: "Bearer metrics-secret" } });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /birdbox_http_requests_total/);
});

test("unauthenticated API errors do not expose change events", async (context) => {
  const database = new MemoryDatabase();
  let eventWrites = 0;
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test",
    authStore: { isAuthenticated: async () => false },
    store: { read: async () => ({ version: 28, nodes: [], peers: [], defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [], ibgpDomains: [], ospfDomains: [], ospfLayout: {} }) },
    secureCookieSetting: false, ping: async () => true, isDeploymentLocked: () => false,
    loadDashboard: async () => { throw new Error("not used"); },
    withDeploymentLock: async (operation) => operation(), withNodeOperationLock: async (_nodeId, operation) => operation(),
    mutationService: {}, addEvent: () => { eventWrites += 1; return { timestamp: "", level: "error", message: "secret", nodeId: null }; },
    getEvents: () => [{ timestamp: "", level: "error", message: "secret node details", nodeId: "secret-node" }], agentBroker: {}, database,
  });
  context.after(() => app.close());
  const response = await app.inject({ method: "POST", url: "/api/auth/setup", headers: { host: "localhost", "content-type": "application/json" }, payload: "{" });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().events, undefined);
  assert.equal(eventWrites, 0);
});

test("production metrics endpoint fails closed when no token is configured", async (context) => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  context.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test", authStore: { isAuthenticated: async () => true },
    store: { read: async () => ({ version: 28, nodes: [], peers: [], defines: [], functions: [], filters: [], rpki: [], staticProtocols: [], directProtocols: [], kernelProtocols: [], sourcePolicies: [], sessions: [], ibgpDomains: [], ospfDomains: [], ospfLayout: {} }) },
    secureCookieSetting: false, ping: async () => true, isDeploymentLocked: () => false,
    loadDashboard: async () => { throw new Error("not used"); },
    withDeploymentLock: async (operation) => operation(), withNodeOperationLock: async (_nodeId, operation) => operation(),
    mutationService: {}, addEvent: () => ({ timestamp: "", level: "info", message: "", nodeId: null }), getEvents: () => [],
    agentBroker: { stats: () => ({ pending: 0, queued: 0, lateResults: 0, timeouts: 0, failures: 0, byMethod: {} }) }, database: new MemoryDatabase(),
  });
  context.after(() => app.close());
  const response = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(response.statusCode, 404);
});

test("denied requests stop before dashboard loading or reading audit records", async t => {
  const database = new MemoryDatabase();
  const reads = [];
  t.mock.method(database, "listAuditEvents", async () => { reads.push("audit"); return []; });
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test", authStore: { isAuthenticated: async () => false },
    secureCookieSetting: false, loadDashboard: async () => { reads.push("dashboard"); return {}; },
    mutationService: {}, addEvent: () => {}, getEvents: () => [], agentBroker: {}, database,
  });
  t.after(() => app.close());
  for (const url of ["/api/dashboard", "/api/session", "/api/audit/events", "/api/agent/status"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().code, "AUTH_REQUIRED");
    assert.equal(response.headers["set-cookie"], undefined);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, []);
});

test("the original authenticated request owns its audit entry through errors, logout and shutdown", async () => {
  const database = new MemoryDatabase();
  const agentBroker = new AgentBroker({ database });
  await agentBroker.initialize();
  let checks = 0;
  const events = [];
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test",
    authStore: { isAuthenticated: async () => { checks++; return true; }, logout: async () => true },
    secureCookieSetting: false, agentBroker, database,
    mutationService: {
      previewDefine: async () => {
        throw Object.assign(new Error('bad password "routing secret"; Authorization: Bearer leaked-value'), {
          status: 422, deployment: { nodeResults: [{ error: 'secret "password-value";' }] },
        });
      },
    },
    addEvent: (_level, message) => events.push({ message }), getEvents: () => events,
  });
  const post = url => app.inject({ method: "POST", url, payload: {}, headers: {
    host: "localhost", cookie: "birdbox_session=test", "user-agent": "browser token=hidden-agent",
  } });
  const response = await post("/api/defines/preview");
  assert.equal(response.statusCode, 422);
  assert.doesNotMatch(JSON.stringify(events), /routing secret|leaked-value/);
  assert.doesNotMatch(response.body, /routing secret|leaked-value|password-value/);
  assert.equal((await post("/api/agent/nodes/edge/upgrade")).statusCode, 409);
  assert.equal((await post("/api/agent/upgrades/batch")).statusCode, 400);
  assert.equal((await post("/api/auth/logout")).statusCode, 200);
  await app.close();
  const audit = await database.listAuditEvents();
  assert.deepEqual(audit.map(({ path, actor }) => [path, actor]), [
    ["/api/auth/logout", "admin"], ["/api/agent/upgrades/batch", "admin"],
    ["/api/agent/nodes/edge/upgrade", "admin"], ["/api/defines/preview", "admin"],
  ]);
  assert.doesNotMatch(JSON.stringify(audit), /hidden-agent/);
  assert.equal(checks, 3);
});

test("the admin JSON boundary sanitizes old audit entries, runtime traces, login devices and upgrade errors", async t => {
  const sensitive = 'Bearer hidden-value password "hidden-password"';
  const database = new MemoryDatabase();
  database.listAuditEvents = async () => [{ path: "/api/nodes/setup-script/hidden-path", detail: sensitive }];
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test", database,
    authStore: { isAuthenticated: async () => true, listSessions: async () => [{ userAgent: sensitive }] },
    secureCookieSetting: false, agentBroker: { batchUpgradeStatus: () => ({ items: [{ error: sensitive }] }) },
    loadDashboard: async () => ({ runtime: { raw: sensitive }, output: sensitive, inventory: { password: "hidden-password" } }),
  });
  t.after(() => app.close());
  for (const url of ["/api/dashboard", "/api/auth/sessions", "/api/audit/events", "/api/agent/upgrades/batch"]) {
    const result = await app.inject({ method: "GET", url });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.headers["x-content-type-options"], "nosniff");
    assert.doesNotMatch(result.body, /hidden-/);
    assert.match(result.body, /redacted/);
  }
});
