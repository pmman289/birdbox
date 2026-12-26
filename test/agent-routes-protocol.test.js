import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";
import { agentRoutes } from "../src/http/agent-routes.js";

async function setup(t) {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const nodeId = "http_test";
  const token = await broker.issueToken(nodeId);
  const app = Fastify();
  await app.register(agentRoutes, { broker });
  t.after(async () => { broker.close(); await app.close(); });
  const post = (endpoint, input = {}, authorization = "Bearer " + token) => app.inject({
    method: "POST", url: "/api/agent/" + endpoint,
    headers: { authorization }, payload: { nodeId, ...input },
  });
  return { nodeId, token, broker, post };
}

test("the v1 delivery handshake authorizes exactly the offered task and retries lost result receipts", async t => {
  const { broker, post, nodeId } = await setup(t);
  const registered = await post("register", { protocolVersion: 1, capabilities: ["bird.apply", "task.delivery_ack"] });
  assert.equal(registered.statusCode, 200);
  const pending = broker.dispatch(nodeId, "bird.apply");
  const offered = await post("tasks/poll", { deliveryAck: true });
  assert.equal(offered.headers["cache-control"], "no-store");
  const { taskId, deliveryId } = offered.json().task;
  const endpoint = "tasks/" + taskId + "/result";
  const result = { taskId, deliveryId, ok: true };
  assert.equal((await post(endpoint, result)).json().accepted, false);
  assert.equal((await post("heartbeat", { taskId, deliveryId: "outdated" })).json().accepted, false);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await post("heartbeat", { taskId, deliveryId })).json(), { ok: true, accepted: true });
  }
  assert.equal((await post(endpoint, { ...result, deliveryId: "outdated" })).json().accepted, false);
  assert.equal(broker.stats().pending, 1);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await post(endpoint, result)).json(), { ok: true, accepted: true });
  }
  assert.equal(Object.hasOwn(await pending, "deliveryId"), false);
  assert.equal(broker.stats().pending, 0);
});

test("v1 handover keeps compatibility heartbeats but isolates registration, task delivery and receipts", async t => {
  const { broker, post, nodeId } = await setup(t);
  const body = { protocolVersion: 1, capabilities: ["bird.apply", "task.delivery_ack"] };
  assert.equal((await post("register", body)).statusCode, 200);
  const next = "Bearer " + await broker.issueToken(nodeId, { preserveExisting: true });
  assert.equal((await post("register", body, next)).statusCode, 200);
  assert.deepEqual((await post("heartbeat")).json(), { ok: true });
  const pending = broker.dispatch(nodeId, "bird.apply");
  for (const [endpoint, payload] of [["register", body], ["tasks/poll", { deliveryAck: true }]]) {
    const rejected = await post(endpoint, payload);
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().code, "AGENT_REGISTRATION_REPLACED");
  }
  const { taskId, deliveryId } = (await post("tasks/poll", { deliveryAck: true }, next)).json().task;
  const endpoint = "tasks/" + taskId + "/result";
  const result = { taskId, deliveryId, ok: true };
  assert.equal((await post("heartbeat", { taskId, deliveryId })).json().accepted, false);
  assert.equal((await post("heartbeat", { taskId, deliveryId }, next)).json().accepted, true);
  assert.equal((await post(endpoint, result)).json().accepted, false);
  assert.equal((await post(endpoint, result, next)).json().accepted, true);
  assert.equal((await pending).ok, true);
  assert.equal((await post(endpoint, result)).json().accepted, false);
});

test("v1 rejects malformed envelopes, mixed credentials and malformed results without consuming work", async t => {
  const { broker, post, nodeId, token } = await setup(t);
  for (const [endpoint, input] of [
    ["register", { protocolVersion: "1" }], ["register", { protocolVersion: 1, capabilities: [true] }],
    ["register", { protocolVersion: 1, hostname: "bad\nname" }], ["register", { protocolVersion: 1, architecture: [] }],
    ["heartbeat", { taskId: {} }], ["heartbeat", { deliveryId: "missing_task" }],
    ["heartbeat", { nodeId: [nodeId] }], ["tasks/poll", { deliveryAck: 1 }],
  ]) {
    const response = await post(endpoint, input);
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, "INVALID_AGENT_REQUEST");
  }
  assert.equal((await post("register", { token, protocolVersion: 1 }, "Basic wrong")).statusCode, 401);
  assert.equal((await post("register", { protocolVersion: 2 })).statusCode, 409);
  assert.equal((await post("register", { protocolVersion: 1 })).statusCode, 200);
  const pending = broker.dispatch(nodeId, "bird.apply");
  const task = (await post("tasks/poll")).json().task;
  const endpoint = "tasks/" + task.taskId + "/result";
  for (const malformed of [{ taskId: "other" }, { stdout: false }, { code: 3.2 }, { code: "x".repeat(129) }]) {
    assert.equal((await post(endpoint, { ...malformed, ok: true })).statusCode, 400);
    assert.equal(broker.stats().pending, 1);
  }
  assert.deepEqual((await post(endpoint, { ok: true })).json(), { ok: true });
  assert.equal((await pending).ok, true);
});
