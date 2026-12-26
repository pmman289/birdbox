import test from "node:test";
import assert from "node:assert/strict";
import { setupResourceApi } from "./helpers/resource-api.js";
import { installTelemetry } from "../src/http/telemetry.js";

const headers = { cookie: "birdbox_session=test", "content-type": "application/json" };

for (const [path, method] of [
  ["runtime", "bird.inspect"],
  ["interfaces", "system.interfaces"],
  ["route-path?target=192.0.2.1", "bird.routes"],
]) {
  test(`disconnect cancels the outstanding ${method} RPC`, { timeout: 5000 }, async t => {
    const h = await setupResourceApi(t);
    const address = await h.app.listen({ host: "127.0.0.1", port: 0 });
    const entered = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    h.failures.set(`one:${method}`, (_params, { signal }) => {
      entered.resolve(signal);
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      return cancelled.promise;
    });
    const client = new AbortController();
    const pending = fetch(`${address}/api/nodes/one/${path}`, { headers, signal: client.signal });
    const signal = await entered.promise;
    assert.equal(signal.aborted, false);
    client.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await cancelled.promise;
    assert.equal(signal.aborted, true);
  });
}

test("disconnect during apply leaves the deployment active until it commits", { timeout: 5000 }, async t => {
  const h = await setupResourceApi(t);
  const disconnected = Promise.withResolvers();
  const recorded = Promise.withResolvers();
  const append = h.database.appendAuditEvent.bind(h.database);
  t.mock.method(h.database, "appendAuditEvent", async event => {
    await append(event);
    recorded.resolve();
  });
  installTelemetry(h.app, { database: h.database, agentBroker: {} });
  h.app.addHook("onRequest", async (request, reply) => {
    reply.raw.once("close", () => disconnected.resolve({ id: request.id, finished: reply.raw.writableFinished }));
  });
  const address = await h.app.listen({ host: "127.0.0.1", port: 0 });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.failures.set("one:bird.apply", (_params, { signal }) => {
    entered.resolve(signal);
    return release.promise;
  });
  const client = new AbortController();
  const pending = fetch(`${address}/api/directs`, {
    headers, method: "POST", signal: client.signal,
    body: JSON.stringify({ name: "test_disconnect", nodeId: "one", label: "业务直连", interfaces: ["eth0"], ipv4: true }),
  });
  try {
    const signal = await entered.promise;
    client.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal((await disconnected.promise).finished, false);
    assert.equal(signal?.aborted ?? false, false);
    assert.equal((await h.store.read()).directProtocols.length, 0);
    assert.equal((await h.database.listAuditEvents()).length, 0);
  } finally {
    release.resolve();
  }
  await h.coordinator.drain();
  assert.equal((await h.store.read()).directProtocols[0].name, "test_disconnect");
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.equal(h.calls.some(call => call.method === "bird.rollback"), false);
  await recorded.promise;
  const events = await h.database.listAuditEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].requestId, (await disconnected.promise).id);
  assert.equal(events[0].actor, "admin");
  assert.equal(events[0].path, "/api/directs");
  assert.equal(events[0].status, 201);
  assert.equal(events[0].outcome, "success");
  assert.doesNotMatch(JSON.stringify(events), /test_disconnect|业务直连/);
});
