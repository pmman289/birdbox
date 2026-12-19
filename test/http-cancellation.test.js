import test from "node:test";
import assert from "node:assert/strict";
import { setupResourceApi } from "./helpers/resource-api.js";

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
    assert.equal(signal?.aborted ?? false, false);
    assert.equal((await h.store.read()).directProtocols.length, 0);
  } finally {
    release.resolve();
  }
  await h.coordinator.drain();
  assert.equal((await h.store.read()).directProtocols[0].name, "test_disconnect");
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.equal(h.calls.some(call => call.method === "bird.rollback"), false);
});
