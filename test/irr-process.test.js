import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createIrrResolver, normalizeIrrResolveRequest, parseBgpq4Json } from "../src/irr-as-set.js";
import { IRR_OUTPUT_LIMIT, runBgpq4 } from "../src/irr-process.js";

const request = { family: 4, asSet: "AS-EXAMPLE", server: "rr.example", databases: ["ripe", " radb "], prefixLimit: 100 };
const row = { prefix: "198.51.100.0/24", exact: true };
const response = JSON.stringify({ birdbox_prefixes: [row] });

function fakeChild(t) {
  const child = Object.assign(new EventEmitter(), {
    stdin: null, stdout: new PassThrough(), stderr: new PassThrough(), kill: t.mock.fn(),
  });
  const controller = new AbortController();
  const work = runBgpq4(["-4"], 500, controller.signal, () => child);
  const settled = killed => {
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(child.kill.mock.callCount(), killed ? 1 : 0);
    if (killed) assert.deepEqual(child.kill.mock.calls[0].arguments, ["SIGKILL"]);
  };
  return { child, controller, work, settled };
}

test("validates registry host, port and database elements before requesting any child", async () => {
  const resolve = createIrrResolver(() => assert.fail("no process expected"));
  for (const server of ["rr..example", "example:0", "a.:43", "rr.example:65536", "[:::]:43", "300.0.0.1", "-rr.example"]) {
    await assert.rejects(resolve({ ...request, server }), { status: 400, code: "IRR_INVALID" });
  }
  for (const databases of ["TEST", ["TEST", {}], Array(33).fill("RIPE")]) {
    await assert.rejects(resolve({ ...request, databases }), { status: 400 });
  }
  for (const server of ["[2001:db8::1]:43", "192.0.2.2", "internal", "rr.example:65535"]) {
    assert.equal(normalizeIrrResolveRequest({ ...request, server }).server, server);
  }
});

test("parsing uses the named list and only accepts exact literal CIDRs from the registry", () => {
  const parsed = parseBgpq4Json(JSON.stringify({ metadata: [], birdbox_prefixes: [row] }), request);
  assert.deepEqual(parsed.entries, [row.prefix]);
  assert.throws(() => parseBgpq4Json(JSON.stringify({ a: [row], b: [row] }), request), { status: 400 });
  for (const prefix of [row.prefix + "+", row.prefix + "{24,28}", [row.prefix], "198.51. 100.0/24"]) {
    assert.throws(() => parseBgpq4Json(JSON.stringify({ x: [{ prefix, exact: true }] }), request), /非精确前缀/);
  }
});

test("resolver bounds active expansions and releases a slot after the underlying lookup finishes", async () => {
  const gate = Promise.withResolvers();
  const args = [];
  const resolve = createIrrResolver(async command => { args.push(command); return gate.promise; });
  const jobs = Array.from({ length: 4 }, () => resolve(request));
  await assert.rejects(resolve(request), { status: 503, code: "IRR_BUSY" });
  assert.equal(args.length, 4);
  gate.resolve(response);
  await Promise.all(jobs);
  const { entries, command } = await resolve(request);
  assert.deepEqual(command, ["bgpq4", "-h", "rr.example", "-S", "RIPE,RADB", "-4", "-j", "-l", "birdbox_prefixes", "AS-EXAMPLE"]);
  assert.deepEqual(entries, [row.prefix]);
});

test("reads split JSON on close, clears deadline and drops the cancellation listener", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { child, work, settled } = fakeChild(t);
  child.stdout.write(response.slice(0, 8));
  child.stdout.end(response.slice(8));
  child.emit("close", 0);
  assert.equal(await work, response);
  t.mock.timers.tick(501);
  settled(false);
});

test("lookup failures redact diagnostics, bound messages, and retain the first process error", async t => {
  const { child, work, settled } = fakeChild(t);
  child.stderr.write("BIRDBOX_AGENT_TOKEN=fixture_value\n" + "x".repeat(8192));
  child.emit("close", 1);
  await assert.rejects(work, err => err.code === "IRR_LOOKUP_FAILED" && err.message.length <= 4096 && !err.message.includes("fixture_value"));
  settled(false);
  const missing = fakeChild(t);
  missing.child.emit("error", Object.assign(new Error("do not echo OS details"), { code: "ENOENT" }));
  missing.child.emit("close", null);
  await assert.rejects(missing.work, { status: 503, code: "IRR_TOOL_MISSING", message: "控制器未安装 bgpq4" });
  missing.settled(false);
});

for (const reason of ["IRR_TIMEOUT", "IRR_OUTPUT_LIMIT", "IRR_READ_FAILED", "AbortError"]) {
  test(`invalidates the running child exactly once for ${reason}, ignoring late events`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { child, work, controller, settled } = fakeChild(t);
    if (reason === "IRR_TIMEOUT") t.mock.timers.tick(500);
    if (reason === "IRR_OUTPUT_LIMIT") {
      const chunk = Buffer.alloc(64 * 1024);
      for (let i = 0; i < IRR_OUTPUT_LIMIT; i += chunk.length) child.stdout.write(chunk);
      child.stderr.write("x");
    }
    if (reason === "IRR_READ_FAILED") child.stderr.emit("error", new Error("broken pipe"));
    controller.abort();
    child.emit("error", new Error("already gone"));
    child.emit("close", 0);
    t.mock.timers.tick(1000);
    await assert.rejects(work, reason === "AbortError" ? { name: reason } : { code: reason });
    settled(true);
  });
}
