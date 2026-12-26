import test from "node:test";
import assert from "node:assert/strict";

import { defaultBgpOptions, defaultChannel } from "../apps/web/src/sessions/session-draft.ts";
import { ApiError, api, invalidateApiSession } from "../apps/web/src/shared/api-client.ts";
import { readCommittedState, reconcileDomain } from "../apps/web/src/shared/reconcile-write.ts";

class TestCustomEvent extends Event {
  constructor(type, options = {}) {
    super(type);
    this.detail = options.detail;
  }
}

function installBrowserFakes(fetchImplementation) {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const originalCustomEvent = globalThis.CustomEvent;
  const events = [];
  globalThis.window = {
    setTimeout,
    clearTimeout,
    dispatchEvent(event) {
      events.push(event);
      return true;
    },
  };
  globalThis.fetch = fetchImplementation;
  globalThis.CustomEvent = TestCustomEvent;
  return {
    events,
    restore() {
      globalThis.window = originalWindow;
      globalThis.fetch = originalFetch;
      globalThis.CustomEvent = originalCustomEvent;
    },
  };
}

test("pairs mutation wait events around a successful write", async (context) => {
  const browser = installBrowserFakes(async () => new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
  context.after(() => browser.restore());

  assert.deepEqual(await api("/api/auth/logout", { method: "POST", body: "{}" }), { ok: true });
  assert.deepEqual(browser.events.map((event) => event.type), ["birdbox:mutation-start", "birdbox:mutation-end"]);
  assert.equal(browser.events[0].detail.presentation.title, "正在退出");
  assert.equal(browser.events[0].detail.requestId, browser.events[1].detail.requestId);
});

test("dispatches the shared authentication event for an expired session", async (context) => {
  const browser = installBrowserFakes(async () => new Response(JSON.stringify({
    error: "登录状态已失效",
    code: "AUTH_REQUIRED",
  }), {
    status: 401,
    headers: { "content-type": "application/json" },
  }));
  context.after(() => browser.restore());

  await assert.rejects(
    api("/api/dashboard"),
    (error) => error instanceof ApiError && error.status === 401 && error.code === "AUTH_REQUIRED",
  );
  assert.deepEqual(browser.events.map((event) => event.type), ["birdbox:auth-required"]);
});

test("marks a timed out deployment write as an unknown outcome", async (context) => {
  const browser = installBrowserFakes((_path, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  context.after(() => browser.restore());

  await assert.rejects(
    api("/api/sessions/apply", { method: "POST", body: "{}", timeoutMs: 1 }),
    (error) => error instanceof ApiError && error.code === "REQUEST_TIMEOUT" && error.unknownOutcome,
  );
  assert.deepEqual(browser.events.map((event) => event.type), [
    "birdbox:mutation-start",
    "birdbox:unknown-mutation-outcome",
    "birdbox:mutation-end",
  ]);
});

test("marks a disconnected deployment response as an unknown outcome", async (context) => {
  const browser = installBrowserFakes(async () => {
    throw new TypeError("Failed to fetch");
  });
  context.after(() => browser.restore());

  await assert.rejects(
    api("/api/sessions/apply", { method: "POST", body: "{}" }),
    (error) => error instanceof ApiError
      && error.code === "NETWORK_ERROR"
      && error.unknownOutcome
      && /正在自动刷新/.test(error.message),
  );
  assert.deepEqual(browser.events.map((event) => event.type), [
    "birdbox:mutation-start",
    "birdbox:unknown-mutation-outcome",
    "birdbox:mutation-end",
  ]);
});

test("gives Direct and Kernel deployments the deployment deadline and reconciles lost responses", async (context) => {
  const browser = installBrowserFakes(async () => { throw new TypeError("Failed to fetch"); });
  context.after(() => browser.restore());
  const deadlines = [];
  globalThis.window.setTimeout = (callback, delay) => {
    deadlines.push(delay);
    return setTimeout(callback, delay);
  };
  for (const path of ["/api/directs/direct_one", "/api/kernels/kernel_one?refresh=true"]) {
    await assert.rejects(api(path, { method: "PUT", body: "{}" }), (error) => error instanceof ApiError && error.unknownOutcome);
  }
  assert.deepEqual(deadlines, [1_810_000, 1_810_000]);
  assert.equal(browser.events.filter((event) => event.type === "birdbox:unknown-mutation-outcome").length, 2);
});

test("preserves Headers and the gateway status when a JSON null error leaves a deployment unconfirmed", async (context) => {
  let receivedHeaders;
  const browser = installBrowserFakes(async (_path, options) => {
    receivedHeaders = options.headers;
    return new Response("null", { status: 502 });
  });
  context.after(() => browser.restore());
  await assert.rejects(api("/api/kernels", {
    method: "POST", headers: new Headers({ "content-type": "application/custom+json", "x-test": "value" }), body: "{}",
  }), (error) => error instanceof ApiError && error.status === 502 && error.unknownOutcome && error.code === null);
  assert.equal(receivedHeaders.get("content-type"), "application/custom+json");
  assert.equal(receivedHeaders.get("x-test"), "value");
});

test("gives Agent promotion the deployment deadline while layout writes use the ordinary deadline", async (context) => {
  const browser = installBrowserFakes(async () => { throw new TypeError("Failed to fetch"); });
  context.after(() => browser.restore());
  const deadlines = [];
  globalThis.window.setTimeout = (callback, delay) => {
    deadlines.push(delay);
    return setTimeout(callback, delay);
  };
  await assert.rejects(api("/api/nodes/node_one/promote-agent", { method: "POST" }), (error) => error.unknownOutcome);
  await assert.rejects(api("/api/ibgp-domains/core/layout", { method: "PATCH", body: "{}" }), (error) => !error.unknownOutcome);
  assert.deepEqual(deadlines, [1_810_000, 60_000]);
  assert.equal(browser.events.filter((event) => event.type === "birdbox:unknown-mutation-outcome").length, 1);
});

test("reconciles a deployment whose successful or gateway response is not JSON", async (context) => {
  let status = 200;
  const browser = installBrowserFakes(async () => new Response("<html>Proxy response</html>", { status }));
  context.after(() => browser.restore());
  for (status of [200, 502]) {
    await assert.rejects(api("/api/sessions/apply", { method: "POST", body: "{}" }),
      (error) => error instanceof ApiError && error.status === status && error.code === "INVALID_RESPONSE" && error.unknownOutcome);
  }
  await assert.rejects(api("/api/dashboard"), (error) => error instanceof ApiError && !error.unknownOutcome);
  assert.equal(browser.events.filter((event) => event.type === "birdbox:unknown-mutation-outcome").length, 2);
});

test("a failed proxy authentication response cannot expire an otherwise valid controller session", async context => {
  let body = "";
  const browser = installBrowserFakes(async () => new Response(body, { status: 401 }));
  context.after(browser.restore);
  for (body of ["", "unauthorized", "<html>Sign in</html>", "{}"]) {
    await assert.rejects(api("/api/auth/status"), error => error instanceof ApiError && error.status === 401);
    assert.deepEqual(browser.events, []);
  }
  body = JSON.stringify({ code: "AUTH_REQUIRED" });
  await assert.rejects(api("/api/dashboard"), error => error instanceof ApiError && error.status === 401);
  assert.deepEqual(browser.events.map(event => event.type), ["birdbox:auth-required"]);
});

test("Pipe mutations refresh unknown outcomes but read-only previews do not", async (context) => {
  const browser = installBrowserFakes(async () => { throw new TypeError("network disconnected"); });
  context.after(() => browser.restore());
  await assert.rejects(() => api("/api/pipes", { method: "POST", body: "{}" }), e => e.unknownOutcome === true);
  assert.equal(browser.events.filter(e => e.type === "birdbox:unknown-mutation-outcome").length, 1);
  browser.events.length = 0;
  await assert.rejects(() => api("/api/pipes/preview", { method: "POST", body: "{}", mutationWait: false }), e => e.unknownOutcome === false);
  assert.equal(browser.events.filter(e => e.type === "birdbox:unknown-mutation-outcome").length, 0);
});

test("validation requests never reconcile lost responses as deployed changes", async (t) => {
  const browser = installBrowserFakes(async () => { throw new TypeError("network disconnected"); });
  t.after(() => browser.restore());
  const deadlines = [];
  globalThis.window.setTimeout = (callback, delay) => {
    deadlines.push(delay);
    return setTimeout(callback, delay);
  };
  for (const path of [
    "ibgp-domains/preview", "ospf/preview", "ospf/render", "sessions/preview?check=true", "nodes/test",
    "defines/irr/resolve", "defines/preview", "filters/preview", "functions/preview", "source-policies/preview",
    "rpki/preview", "directs/preview", "kernels/preview", "pipes/preview", "statics/preview",
  ]) {
    await assert.rejects(api(`/api/${path}`, { method: "POST", body: "{}" }),
      e => e.code === "NETWORK_ERROR" && !e.unknownOutcome);
  }
  assert.ok(deadlines.every(delay => delay === 120_000));
  assert.ok(!browser.events.some(event => event.type === "birdbox:unknown-mutation-outcome"));
  // A resource named "preview" can still be edited.
  await assert.rejects(api("/api/filters/preview", { method: "PUT", body: "{}" }), e => e.unknownOutcome);
});

test("a validation timeout preserves the draft and makes no claim about applied changes", async (t) => {
  const browser = installBrowserFakes((_path, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  t.after(() => browser.restore());
  await assert.rejects(api("/api/ospf/preview", { method: "POST", timeoutMs: 2, mutationWait: false }),
    e => e.code === "REQUEST_TIMEOUT" && !e.unknownOutcome && !e.message.includes("变更"));
  assert.deepEqual(browser.events, []);
});

test("empty deployment replies and ambiguous controller commits both require reconciliation", async (t) => {
  const replies = [
    new Response("", { status: 200 }), new Response(null, { status: 502 }),
    Response.json(null), Response.json({ code: "COMMIT_OUTCOME_UNKNOWN", error: "待恢复" }, { status: 503 }),
  ];
  const browser = installBrowserFakes(async () => replies.shift());
  t.after(() => browser.restore());
  for (const code of ["INVALID_RESPONSE", "INVALID_RESPONSE", "INVALID_RESPONSE", "COMMIT_OUTCOME_UNKNOWN"]) {
    await assert.rejects(api("/api/sessions/apply?check=true", { method: "POST" }),
      e => e.code === code && e.unknownOutcome);
  }
  assert.deepEqual(browser.events.filter(e => e.type === "birdbox:unknown-mutation-outcome").map(e => e.detail.path),
    Array(4).fill("/api/sessions/apply"));
});

test("late authentication errors after cancellation cannot sign out a newer session", async (t) => {
  const late = Promise.withResolvers();
  const browser = installBrowserFakes(() => late.promise);
  t.after(() => browser.restore());
  const caller = new AbortController();
  const canceled = api("/api/dashboard", { signal: caller.signal });
  const fromPreviousLogin = api("/api/auth/status");
  caller.abort();
  invalidateApiSession();
  late.resolve(Response.json({ code: "AUTH_REQUIRED" }, { status: 401 }));
  await assert.rejects(canceled, { name: "AbortError" });
  await assert.rejects(fromPreviousLogin, { name: "AbortError" });
  assert.deepEqual(browser.events, []);
  globalThis.fetch = async () => Response.json({ authenticated: true });
  assert.deepEqual(await api("/api/auth/status"), { authenticated: true });
});

test("committed inventory with cleanup pending refreshes as a known outcome", async t => {
  const browser = installBrowserFakes(async () => Response.json({
    error: "已提交", code: "DEPLOYMENT_CLEANUP_PENDING", deployment: { applied: true },
  }, { status: 503 }));
  t.after(browser.restore);
  await assert.rejects(api("/api/nodes/one", { method: "DELETE" }), e =>
    e instanceof ApiError && e.committed && !e.unknownOutcome && e.message === "已提交");
  assert.deepEqual(browser.events.map(event => event.type), [
    "birdbox:mutation-start", "birdbox:deployment-committed", "birdbox:mutation-end",
  ]);
});

test("gateway JSON without a controller result cannot confirm a failed write", async t => {
  const messages = [
    Response.json({ error: "upstream timeout" }, { status: 504 }),
    Response.json({ error: "timeout", ok: false, code: "UPSTREAM_TIMEOUT" }, { status: 504 }),
    Response.json({ error: "timeout", ok: false }, { status: 502 }),
    Response.json({ error: "connection reset" }, { status: 520 }),
    Response.json({ error: "failed", deployment: { applied: false } }, { status: 502 }),
    Response.json({ error: "recovering", events: [] }, { status: 503 }),
    Response.json({ error: "busy", code: "TASK_BUSY" }, { status: 503 }),
  ];
  const browser = installBrowserFakes(async () => messages.shift());
  t.after(() => browser.restore());
  for (const unknown of [true, true, true, true, false, false, false]) {
    await assert.rejects(api("/api/ospf", { method: "POST", body: "{}" }),
      e => e instanceof ApiError && e.unknownOutcome === unknown);
  }
  assert.equal(browser.events.filter(e => e.type === "birdbox:unknown-mutation-outcome").length, 4);
});

test("domain reconciliation only reads, retries an unchanged revision, and stops on expiry or other writes", async t => {
  const calls = [];
  const domain = { id: "core", name: "Core", nodeConfigs: [], links: [], layout: {} };
  const empty = { domains: [], drafts: {}, inventory: { ospfDomains: [] } };
  const responses = [
    { ...empty, inventoryRevision: 1, matchesPreview: false },
    { inventoryRevision: 2, matchesPreview: true, domains: [domain], drafts: {}, inventory: { ospfDomains: [domain] } },
    { inventoryRevision: 2, matchesPreview: false, domains: [] },
    { inventoryRevision: 1, matchesPreview: null, domains: [] },
    { ...empty, inventoryRevision: 2, drafts: { core: {} } },
    { ...empty, inventoryRevision: 2 },
  ];
  const browser = installBrowserFakes(async (path, options) => {
    calls.push([path, options.method ?? "GET"]);
    return Response.json(responses.shift());
  });
  t.after(() => browser.restore());
  window.setTimeout = (fn, delay) => setTimeout(fn, delay === 1500 ? 1 : delay);
  const check = (action = { kind: "apply", previewId: "ticket" }) =>
    reconcileDomain("/api/ospf", "core", 1, action, new AbortController().signal);
  assert.equal((await check()).inventoryRevision, 2);
  assert.equal(calls.length, 2);
  assert.equal(await check(), null);
  assert.equal(await check(), null);
  assert.equal(await check({ kind: "apply" }), null);
  assert.equal(calls.length, 4);
  assert.equal(await check({ kind: "delete" }), null);
  assert.equal((await check({ kind: "delete" })).domains.length, 0);
  assert.deepEqual(calls, [
    ...Array(4).fill(["/api/ospf?previewId=ticket", "GET"]),
    ...Array(2).fill(["/api/ospf", "GET"]),
  ]);
  assert.deepEqual(browser.events, []);
});

test("incomplete lists, strings and unadvanced revisions cannot confirm writes after disconnection", async t => {
  const domain = { id: "core", name: "Core", nodeConfigs: [], links: [], layout: {} };
  const full = { inventoryRevision: 2, matchesPreview: true, domains: [domain], drafts: {}, inventory: { ospfDomains: [domain] } };
  let response;
  const browser = installBrowserFakes(async () => Response.json(response));
  t.after(browser.restore);
  const read = action => reconcileDomain("/api/ospf", "core", 1, action, new AbortController().signal);
  for (const patch of [{ inventoryRevision: 1 }, { matchesPreview: "false" }, { inventory: {} }, { domains: [{ id: "core" }] }]) {
    response = { ...full, ...patch };
    assert.equal(await read({ kind: "apply", previewId: "v" }), null);
  }
  for (response of [{ domains: [] }, { inventoryRevision: 2, domains: [] }, { ...full, domains: [] }]) {
    assert.equal(await read({ kind: "delete" }), null);
  }
  response = { inventoryRevision: 1, domains: [], drafts: {}, inventory: { ospfDomains: [] } };
  assert.equal(await read({ kind: "delete" }), null);
  assert.deepEqual(await read({ kind: "delete", draftOnly: true }), response);
});

test("a stale editor cannot accept a late match or continue retrying after it closes", async t => {
  const browser = installBrowserFakes();
  t.after(() => browser.restore());
  const editor = new AbortController();
  const read = Promise.withResolvers();
  let count = 0;
  const result = readCommittedState(1, editor.signal, () => {
    count++;
    return read.promise;
  });
  editor.abort();
  read.resolve({ matchesPreview: true, inventoryRevision: 2 });
  assert.equal(await result, null);
  assert.equal(count, 1);
});

test("links failed changes to an audited request without copying form values or URLs to events", async t => {
  const id = "300fb726-cacc-4484-a0d4-d02aa77c6776";
  const browser = installBrowserFakes(async () => Response.json({ code: "INVALID", error: "验证失败" }, {
    status: 400, headers: { "x-request-id": id },
  }));
  t.after(browser.restore);
  await assert.rejects(api("/api/functions/preview?origin=peer", {
    method: "POST", body: JSON.stringify({ password: "do not copy" }), mutationWait: false,
  }), error => error instanceof ApiError && error.requestId === id && error.message === "验证失败");
  await assert.rejects(api("/api/dashboard"), error => error.requestId === id);
  assert.deepEqual(browser.events.map(event => [event.type, event.detail]), [["birdbox:operation-failed", { id }]]);
});

test("Peer writes and Agent credential rotation reconcile lost or incomplete receipts once", async t => {
  const rotate = JSON.stringify({ id: "node1", rotateCredential: true });
  for (const [method, path, body] of [
    ["POST", "/api/nodes/node1/peers", "{}"], ["DELETE", "/api/peers/peer1", "{}"],
    ["PUT", "/api/peers/peer1", "{}"], ["POST", "/api/nodes/setup-script", rotate],
  ]) {
    for (const reply of [
      () => Response.json({ error: "gateway timeout" }, { status: 504 }),
      () => { throw new TypeError("offline"); },
      () => new Response(""),
      () => Response.json({}),
    ]) {
      const browser = installBrowserFakes(async () => reply());
      try {
        await assert.rejects(api(path, { method, body }), e => e instanceof ApiError && e.unknownOutcome, path);
        assert.deepEqual(browser.events.filter(e => e.type === "birdbox:unknown-mutation-outcome").map(e => e.detail), [{ path, method }]);
      } finally { browser.restore(); }
    }
  }
  const browser = installBrowserFakes(async () => Response.json({ script: "# installer", nodeId: "different" }));
  t.after(() => browser.restore());
  await assert.rejects(api("/api/nodes/setup-script", { method: "POST", body: rotate }),
    e => e.code === "INVALID_RESPONSE" && e.unknownOutcome);
});

test("an uncertain account operation never claims success or starts a deployment refresh", async t => {
  let send;
  const browser = installBrowserFakes(async () => send());
  t.after(() => browser.restore());
  for (const action of ["logout", "password", "setup", "login", "sessions", "sessions/one"]) {
    const method = action.startsWith("sessions") ? "DELETE" : "POST";
    for (send of [
      () => Response.json({}), () => new Response(""), () => Response.json({ error: "timeout" }, { status: 504 }),
      () => Response.json({ code: "AUTH_COMMIT_OUTCOME_UNKNOWN" }, { status: 503 }),
      () => { throw new TypeError("offline"); },
    ]) {
      await assert.rejects(api("/api/auth/" + action, { method }), e => e instanceof ApiError && e.unknownOutcome, action);
    }
  }
  assert.equal(browser.events.some(e => e.type === "birdbox:unknown-mutation-outcome"), false);
});

test("only explicit authentication status can end a console session", async t => {
  const { readAuthStatus } = await import("../apps/web/src/auth/auth-status.ts");
  let value;
  const browser = installBrowserFakes(async () => Response.json(value));
  t.after(() => browser.restore());
  for (value of [{}, null, { authenticated: false }, { configured: false, authenticated: true },
    { configured: "true", authenticated: false }, { configured: true, authenticated: "false" }]) {
    await assert.rejects(readAuthStatus(), /登录状态响应不完整/);
  }
  assert.equal(browser.events.length, 0);
  value = { configured: true, authenticated: false };
  assert.deepEqual(await readAuthStatus(), value);
});

test("2xx alone never confirms a write to a node, protocol, draft, layout or selected resource", async t => {
  let receipt;
  const browser = installBrowserFakes(async () => Response.json(receipt));
  t.after(() => browser.restore());
  const revision = { inventoryRevision: 7 };
  const node = { id: "r1" };
  const deployment = { nodeIds: ["r1"], nodes: [{ id: "r1", name: "Edge" }], sessions: [], applied: true };
  const removed = { ...revision, deployment, cleanupRequired: false, inventory: { nodes: [] } };
  const forced = { ...removed, cleanupRequired: true, deployment: { ...deployment, applied: false } };
  const saved = { ...revision, deployment, resource: { id: "a" }, inventory: { staticProtocols: [{ id: "a" }] } };
  const confirmation = { ...revision, confirmed: true, taskId: "task_1" };
  const base = { inventoryRevision: 6 };
  const skipped = { applied: false, nodeIds: [], nodes: [], sessions: [] };
  const ospf = { id: "domain", name: "OSPF", nodeConfigs: [], links: [], layout: {} };
  const ibgp = { id: "domain", name: "iBGP", asn: 64512, members: [], adjacencies: [], layout: {} };
  const draft = { ...revision, domain: ospf, draft: true, deployment: skipped, savedAt: "2026-12-26T00:00:01Z" };
  const discard = { ...revision, draft: true, deletedDraftId: ospf.id, deployment: skipped, inventory: { ospfDomains: [] } };
  const applied = { ...revision, domain: ospf, inventory: { ospfDomains: [ospf] }, deployment };
  const mesh = { ...revision, domain: ibgp, inventory: { ibgpDomains: [ibgp] }, deployment };
  const session = {
    id: "s1", nodeId: "r1", peerId: "p1", enabled: true, protocolName: "external",
    localAsn: 64512, localPort: 179, localAddress: null, sessionType: "ebgp", bgp: defaultBgpOptions(), channels: { ipv4: defaultChannel(), ipv6: defaultChannel() },
  };
  const connected = {
    ...revision, applied: true, enabled: true, established: false, session, config: "cfg", sessionConfig: "s", events: [],
    deployment: { ...deployment, sessions: [{ id: "s1", nodeId: "r1", protocolName: "external" }] },
  };
  const promoted = { ...revision, deployment: skipped, node: { ...node, transport: "agent" }, inventory: { nodes: [{ ...node, transport: "agent" }] } };
  const scoped = { ...saved, resource: { id: "a", nodeIds: ["r1"] }, inventory: { staticProtocols: [{ id: "a", nodeIds: ["r1"] }] } };
  const cases = [
    ["/api/nodes/r1", "DELETE", {}, removed, [
      forced, { ...removed, inventory: { nodes: [node] } }, { ...removed, cleanupRequired: undefined },
      { ...removed, inventoryRevision: "7" }, { ...removed, deployment: { ...deployment, nodeIds: ["r2"] } },
    ]],
    ["/api/nodes/r1?force=true", "DELETE", {}, forced, [removed, { ...forced, cleanupRequired: false }]],
    ["/api/nodes/r1?force=false", "DELETE", {}, removed, [forced]],
    ["/api/nodes/r1", "PUT", node, { ...revision, node, inventory: { nodes: [node] }, deployment },
      [{ ...revision, node: { id: "r2" } }]],
    ["/api/nodes/r1/promote-agent", "POST", revision, promoted, [
      { ...promoted, inventoryRevision: 8 }, { ...promoted, deployment },
      { ...promoted, inventory: { nodes: [{ ...node, transport: "ssh" }] } },
    ]],
    ["/api/nodes", "POST", { ...base, ...node, transport: "agent" }, { ...promoted, agentToken: "temporary" }, [
      promoted, { ...promoted, agentToken: "temporary", inventoryRevision: 6 },
    ]],
    ["/api/peers/p1", "DELETE", {}, { ...revision, deployment, inventory: { peers: [] } },
      [{ ...revision, inventory: { peers: [{ id: "p1" }] } }]],
    ["/api/nodes/r1/peers", "POST", { candidateId: "p1" }, { ...revision, deployment, peer: { id: "p1", nodeId: "r1" }, inventory: { peers: [{ id: "p1", nodeId: "r1" }] } },
      [{ ...revision, peer: { id: "p2", nodeId: "r1" } }, { ...revision, peer: { id: "p1", nodeId: "r3" } }]],
    ["/api/ospf/domain", "PUT", { ...revision, mode: "draft" }, draft, [
      { ...draft, savedAt: null }, { ...draft, draft: false }, { ...draft, domain: { id: "domain" } }, { ...draft, domain: { ...ospf, id: "other" } },
      { ...draft, deployment }, { ...draft, inventoryRevision: 8 },
    ]],
    ["/api/ospf/domain", "DELETE", { ...revision, draftOnly: true }, discard,
      [{ ...discard, deletedDraftId: "other" }, { ...discard, draft: false }, { ...discard, deployment }]],
    ["/api/ospf/domain", "DELETE", { ...base, draftOnly: false }, { ...revision, deployment, inventory: { ospfDomains: [] } }, [discard]],
    ["/api/ospf/domain", "PUT", { ...base, mode: "apply" }, applied, [
      draft, { ...applied, domain: { id: "domain" } }, { ...applied, inventoryRevision: 6 },
      { ...applied, deployment: skipped }, { ...applied, inventory: { ospfDomains: [{ id: "domain" }] } },
      { ...applied, domain: { ...ospf, nodeConfigs: [null] } },
    ]],
    ["/api/ospf/layout", "PATCH", {}, { ...revision, layout: {} }, [{ ...revision, layout: "invalid" }, { ...revision, layout: { r1: {} } }]],
    ["/api/ibgp-domains/domain/layout", "PATCH", {}, { ...revision, domain: ibgp },
      [{ ...revision, domain: { id: "domain" } }, { ...revision, domain: { ...ibgp, id: "another" } }]],
    ["/api/ibgp-domains/domain", "PUT", base, mesh, [
      { ...mesh, domain: { id: "domain" } }, { ...mesh, inventoryRevision: 6 }, { ...mesh, inventory: undefined },
      { ...mesh, deployment: undefined }, { ...mesh, domain: { ...ibgp, members: [{}] } },
    ]],
    ["/api/sessions/apply", "POST", { ...session, ...base }, connected, [
      { ...connected, session: { ...session, peerId: "p2" } }, { ...connected, inventoryRevision: 8 },
      { ...connected, session: { id: "s1", nodeId: "r1", peerId: "p1" } }, { ...connected, enabled: false },
      { ...connected, deployment }, { ...connected, deployment: undefined }, { ...connected, deployment: skipped },
      { ...connected, sessionConfig: undefined }, { ...connected, session: { ...session, channels: {} } },
      { ...connected, session: { ...session, channels: { ipv4: {}, ipv6: {} } } },
      { ...connected, session: { ...session, localAsn: 64513 } }, { ...connected, session: { ...session, bgp: {} } },
    ]],
    ["/api/sessions/s1", "DELETE", base, { ...revision, inventory: { sessions: [] }, deployment },
      [{ ...revision, inventory: { sessions: [] } }, { ...revision, inventory: { sessions: [] }, deployment: skipped }]],
    ["/api/sessions/s1/control", "POST", { action: "disable" }, { sessionId: "s1", action: "disable", enabled: false, result: { ok: true } },
      [{ sessionId: "s1", action: "enable", enabled: true, result: { ok: true } }]],
    ["/api/statics/a", "PUT", { id: "a", inventoryRevision: 6 }, saved, [
      { ...revision, resource: { id: "a" } }, { ...saved, deployment: undefined }, { ...saved, inventory: undefined },
      { ...saved, inventoryRevision: 6 }, { ...saved, inventoryRevision: 8 }, { ...saved, deployment: { applied: true } },
      { ...saved, deployment: { ...deployment, applied: false } },
      { ...saved, deployment: { ...deployment, nodeResults: [] } },
      ...["failed", "rolled_back", "not_attempted", "unknown"].map(status =>
        ({ ...saved, deployment: { ...deployment, nodeResults: [{ nodeId: "r1", status }] } })),
      { ...saved, deployment: { ...deployment, nodeResults: [{ nodeId: "r2", status: "success" }] } },
      { ...saved, deployment: { ...deployment, rollback: { attempted: true, succeeded: true } } },
      { ...saved, deployment: { ...deployment, nodeResults: [{ nodeId: "r1", status: "success", error: "failed" }] } },
      { ...saved, deployment: { ...deployment, nodes: [] } }, { ...saved, deployment: { ...deployment, sessions: null } },
      { ...saved, deployment: { ...deployment, nodes: [{ id: "another", name: "router" }] } },
      { ...saved, deployment: { ...deployment, sessions: [{}] } }, { ...saved, resource: { id: "other" } },
      { ...revision, resource: { id: "b" } }, { ...revision, resource: { id: "a" }, inventory: { staticProtocols: [] } },
    ]],
    ["/api/statics/a", "PUT", { ...base, id: "a", nodeIds: ["r1"] }, scoped, [
      { ...scoped, resource: { id: "a", nodeIds: null } },
      { ...scoped, inventory: { staticProtocols: [{ id: "a", nodeIds: ["r2"] }] } },
    ]],
    ["/api/defines/a/move", "POST", { ...revision, direction: "up" },
      { ...saved, inventory: { defines: [saved.resource] }, deployment: skipped },
      [{ ...saved, inventory: { defines: [saved.resource] } }]],
    ["/api/source-policy-tasks/task_1/confirm", "POST", { ...revision, taskRevision: 2 }, confirmation,
      [{ ...confirmation, confirmed: false }, { ...confirmation, taskId: "task_2" }, { ...confirmation, inventoryRevision: 8 }]],
    ["/api/pipes/one", "DELETE", {}, { ...revision, deployment, inventory: { pipeProtocols: [] } },
      [{ ...revision, inventory: { pipeProtocols: [{ id: "one" }] } }]],
    ["/api/agent/nodes/r1/upgrade", "POST", {},
      { nodeId: "r1", taskId: "upgrade_1", targetVersion: "new", stage: "replaced", ok: true, stdout: "", stderr: "" },
      [{ ok: false }, { ok: true, stdout: "", stderr: "" },
        { nodeId: "r2", taskId: "upgrade_1", targetVersion: "new", stage: "replaced", ok: true, stdout: "", stderr: "" }]],
    ["/api/agent/upgrades/batch", "POST", { nodes: [{ nodeId: "r1" }] },
      { job: { id: "j", targetVersion: "new", status: "running", currentNodeId: "r1", createdAt: "2026-02-01T12:00:00Z",
        startedAt: "2026-02-01T12:00:00Z", finishedAt: null, items: [{ nodeId: "r1", targetVersion: "new", status: "running",
          runningVersion: null, verifyUntil: null, startedAt: "2026-02-01T12:00:00Z", finishedAt: null, error: null }] } },
      [{ job: { id: "j", status: "running", items: [{ nodeId: "r2", status: "running" }] } }]],
  ];
  for (const [path, method, body, valid, invalid] of cases) {
    const options = { method, body: JSON.stringify(body) };
    for (receipt of [{ ok: true }, { message: "success" }, ...invalid]) {
      await assert.rejects(api(path, options), e => e instanceof ApiError && e.code === "INVALID_RESPONSE"
        && e.unknownOutcome, method + " " + path + " accepted " + JSON.stringify(receipt));
    }
    receipt = valid;
    assert.deepEqual(await api(path, options), valid);
  }
});

test("consecutive checks of the same object and revision cannot accept one another's successful review", async t => {
  const ids = [];
  const header = "x-birdbox-review-id";
  const valid = { valid: true, inventoryRevision: 7, candidateHash: "A", previewId: "ticket" };
  const browser = installBrowserFakes(async (_path, options) => {
    ids.push(options.headers.get(header));
    return Response.json(valid, { headers: ids.length === 3 ? {} : { [header]: ids[0] } });
  });
  t.after(browser.restore);
  const check = asn => api("/api/sessions/preview?peer=peer", {
    method: "POST", body: JSON.stringify({ inventoryRevision: 7, localAsn: asn }), mutationWait: false,
  });
  assert.deepEqual(await check(64511), valid);
  for (const asn of [64512, 64513]) {
    await assert.rejects(check(asn), error => error.code === "PREVIEW_REQUEST_MISMATCH" && !error.unknownOutcome);
  }
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/);
});

test("eBGP preflight diagnostics returned as HTTP 422 explain the failed check", async t => {
  const browser = installBrowserFakes(async () => Response.json({
    valid: false, validation: { ok: false, stderr: "line 42: invalid BGP parameter", stdout: "parser output" },
  }, { status: 422 }));
  t.after(() => browser.restore());
  for (const path of ["/api/sessions/preview", "/api/sessions/apply"]) {
    await assert.rejects(api(path, { method: "POST", body: "{}" }), e =>
      e instanceof ApiError && e.status === 422 && !e.unknownOutcome && e.message.includes("line 42"));
  }
});

test("a failed business preflight remains readable and links to the matching audit event even on HTTP 200", async t => {
  const id = "300fb726-cacc-4484-a0d4-d02aa77c6776";
  const body = { valid: false, configs: [{ nodeId: "first", validation: { ok: false } }] };
  const browser = installBrowserFakes(async () => Response.json(body, {
    headers: { "x-request-id": id, "x-birdbox-audit-outcome": "error" },
  }));
  t.after(browser.restore);
  const options = { method: "POST", body: "{}", mutationWait: false };
  assert.deepEqual(await api("/api/ospf/preview", options), body);
  await api("/api/ospf/render", options);
  await api("/api/dashboard");
  assert.deepEqual(browser.events.map(event => [event.type, event.detail]), [["birdbox:operation-failed", { id }]]);
});
