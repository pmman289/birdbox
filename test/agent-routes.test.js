import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";
import { agentRoutes } from "../src/http/agent-routes.js";
import { mutationRoutes } from "../src/http/mutation-routes.js";

test("Agent HTTP polling API authenticates and returns queued tasks", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("route_agent");
  const app = Fastify();
  await app.register(agentRoutes, { broker });
  const register = await app.inject({ method: "POST", url: "/api/agent/register", payload: { nodeId: "route_agent", token, agentVersion: "test", protocolVersion: 1 } });
  assert.equal(register.statusCode, 200);
  const pending = broker.dispatch("route_agent", "system.info", {}, 2000);
  const poll = await app.inject({ method: "POST", url: "/api/agent/tasks/poll", headers: { authorization: `Bearer ${token}` }, payload: { nodeId: "route_agent" } });
  assert.equal(poll.statusCode, 200);
  const task = poll.json().task;
  assert.equal(task.method, "system.info");
  const result = await app.inject({ method: "POST", url: `/api/agent/tasks/${task.taskId}/result`, headers: { authorization: `Bearer ${token}` }, payload: { nodeId: "route_agent", ok: true, stdout: "", stderr: "", result: { ok: true } } });
  assert.equal(result.statusCode, 200);
  assert.equal((await pending).ok, true);
  await app.close();
});

test("Agent release download accepts the mipsle spelling used by setup scripts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "birdbox-agent-route-"));
  try {
    await writeFile(path.join(directory, "birdbox-agent-mipsle"), "agent-mipsle");
    const app = Fastify();
    await app.register(agentRoutes, { broker: new AgentBroker({ database: new MemoryDatabase() }), binaryPath: directory });
    for (const arch of ["mipsle", "mipsel"]) {
      const response = await app.inject({ method: "GET", url: `/api/agent/releases/latest/download?arch=${arch}` });
      assert.equal(response.statusCode, 200);
      assert.equal(response.body, "agent-mipsle");
    }
    await app.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Agent status exposes versions and bounded task metrics", async () => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const token = await broker.issueToken("status_agent");
  await broker.register({ nodeId: "status_agent", token, agentVersion: "0.38.0-alpha.16", protocolVersion: 1 });
  const payload = { agents: broker.statuses(), versions: broker.versions(), tasks: broker.stats() };
  assert.equal(payload.versions[0].agentVersion, "0.38.0-alpha.16");
  assert.equal(payload.tasks.pending, 0);
});

test("a poll after controller restart requests registration without consuming queued work", async t => {
  const database = new MemoryDatabase();
  const before = new AgentBroker({ database });
  await before.initialize();
  const nodeId = "restart";
  const token = await before.issueToken(nodeId);
  const broker = new AgentBroker({ database });
  await broker.initialize();
  const app = Fastify();
  t.after(() => app.close());
  await app.register(agentRoutes, { broker });
  const post = (url, extras = {}) => app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload: { nodeId, ...extras } });
  const pending = broker.dispatch(nodeId, "bird.stage", {}, 2000);
  const response = await post("/api/agent/tasks/poll");
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, "AGENT_REGISTRATION_REQUIRED");
  assert.equal(broker.stats().queued, 1);
  assert.equal((await post("/api/agent/register", { protocolVersion: 1, agentVersion: "test" })).statusCode, 200);
  const task = (await post("/api/agent/tasks/poll")).json().task;
  const url = `/api/agent/tasks/${task.taskId}/result`;
  assert.equal((await post(url, { ok: "false" })).statusCode, 400);
  assert.equal(broker.stats().pending, 1);
  assert.equal((await post(url, { ok: false, code: "STAGE_FAILED", token })).statusCode, 200);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, "STAGE_FAILED");
  assert.equal(Object.hasOwn(result, "token"), false);
});

test("Agent heartbeat only advertises cancellation for the requested task and authenticated node", async t => {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const nodeId = "checking";
  const token = await broker.issueToken(nodeId);
  const other = await broker.issueToken("other");
  await broker.register({ nodeId, token, agentVersion: "test", protocolVersion: 1 });
  const app = Fastify();
  await app.register(agentRoutes, { broker });
  t.after(() => app.close());
  const heartbeat = (taskId, id = nodeId, credential = token) => app.inject({
    method: "POST", url: "/api/agent/heartbeat", headers: { authorization: `Bearer ${credential}` },
    payload: { nodeId: id, taskId },
  });
  assert.deepEqual((await heartbeat()).json(), { ok: true });
  for (const method of ["bird.inspect", "bird.stage"]) {
    const controller = new AbortController();
    const pending = broker.dispatch(nodeId, method, {}, 2000, { signal: controller.signal });
    const { taskId } = await broker.poll(nodeId, token);
    assert.equal((await heartbeat(taskId, nodeId, other)).statusCode, 401);
    assert.deepEqual((await heartbeat(taskId, "other", other)).json(), { ok: true, cancelled: true });
    assert.deepEqual((await heartbeat(taskId)).json(), { ok: true, cancelled: false });
    controller.abort();
    assert.equal((await pending).code, "TASK_CANCELLED");
    assert.deepEqual((await heartbeat(taskId)).json(), { ok: true, cancelled: true });
  }
});

test("HTTP batch upgrades use the registered package and skip a replacement while a download is running", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "birdbox-upgrade-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "birdbox-agent-mips64le"), "inert release fixture");
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const app = Fastify();
  t.after(() => app.close());
  await app.register(agentRoutes, { broker, binaryPath: directory });
  await app.register(mutationRoutes, {
    authStore: { isAuthenticated: async () => true }, secureCookieSetting: false, agentBroker: broker,
    agentPublicUrl: "https://controller.example", agentBinaryPath: directory, appVersion: "new", service: {},
  });
  const auth = new Map();
  async function call(nodeId, endpoint, body = {}) {
    const response = await app.inject({
      method: "POST", url: "/api/agent/" + endpoint, headers: { authorization: "Bearer " + auth.get(nodeId) },
      payload: { nodeId, ...body },
    });
    assert.equal(response.statusCode, 200);
    return response.json();
  }
  for (const nodeId of ["first", "replacement", "current", "legacy"]) {
    auth.set(nodeId, await broker.issueToken(nodeId));
    await call(nodeId, "register", {
      protocolVersion: 1, agentVersion: nodeId === "current" ? "new" : nodeId === "legacy" ? "" : "old", architecture: "mips64el",
    });
  }
  const url = "/api/agent/upgrades/batch";
  for (const payload of [
    { expectedTarget: "superseded", nodes: [{ nodeId: "first" }] },
    { expectedTarget: "new", nodes: [{ nodeId: "first", expectedVersion: "changed" }] },
    { expectedTarget: "new", nodes: [{ nodeId: "current", expectedVersion: "new" }] },
    { expectedTarget: "new", nodes: [{ nodeId: "legacy", expectedVersion: "unknown" }] },
  ]) {
    const rejected = await app.inject({ method: "POST", url, payload });
    assert.equal(rejected.statusCode, 409, rejected.body);
    assert.equal(broker.pendingTasks("first").length, 0);
  }
  const submitted = await app.inject({
    method: "POST", url, payload: { nodes: [
      { nodeId: "first", params: { url: "https://ignored.example", targetPath: "/not-used" } },
      { nodeId: "replacement" }, { nodeId: "current" }, { nodeId: "offline" }, { nodeId: "first" }, { nodeId: "legacy" },
    ] },
  });
  assert.equal(submitted.statusCode, 202, submitted.body);
  assert.deepEqual(submitted.json().job.items.map(row => row.nodeId), ["first", "replacement", "current", "offline", "legacy"]);
  assert.equal(broker.pendingTasks("first").length, 1);
  const { task } = await call("first", "tasks/poll");
  assert.equal(task.method, "agent.self_upgrade");
  assert.equal(task.params.url, "https://controller.example/api/agent/releases/latest/download?arch=mips64le");
  assert.equal(task.params.targetPath, "/usr/local/bin/birdbox-agent");
  assert.equal(broker.pendingTasks("replacement").length, 0);
  await call("replacement", "register", { protocolVersion: 1, agentVersion: "other", architecture: "arm64" });
  await call("first", "tasks/" + task.taskId + "/result", {
    ok: true, stdout: "x".repeat(6000), result: { version: "new", detail: "unused".repeat(100_000) },
  });
  const verifying = (await app.inject({ method: "GET", url })).json().job;
  assert.equal(verifying.status, "running");
  assert.equal(verifying.items[0].status, "verifying");
  assert.equal(verifying.items[0].runningVersion, null);
  await call("first", "register", { protocolVersion: 1, agentVersion: "new", architecture: "mips64el" });
  const status = await app.inject({ method: "GET", url });
  assert.equal(status.statusCode, 200);
  const { job } = status.json();
  assert.equal(job.id, submitted.json().job.id);
  assert.equal(job.status, "completed");
  assert.deepEqual(job.items.map(item => item.status), ["success", "skipped", "skipped", "skipped", "skipped"]);
  assert.match(job.items[4].error, /运行版本未知/);
  assert.equal(broker.pendingTasks("legacy").length, 0);
  assert.equal(job.items[0].result.stdout.length, 4096);
  assert.deepEqual(job.items[0].result.result, { version: "new" });
  assert.match(job.items[1].error, /重新注册/);
  assert.match(job.items[2].error, /最新版本/);
  assert.match(job.items[3].error, /未连接/);
  assert.deepEqual(job.items.slice(1).map(row => row.skipKind), ["registration_changed", "current", "offline", "version_unknown"]);
  assert.equal(broker.stats().pending, 0);
});
