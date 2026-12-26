import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runNodeProcess } from "../src/node-process.js";

function processFixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: t.mock.fn(), exitCode: null, signalCode: null,
  });
  const controller = new AbortController();
  let complete;
  const options = { encoding: "utf8", timeout: 250, signal: controller.signal };
  const work = runNodeProcess("ssh", ["fixture command"], options, "payload", (_exe, _args, _options, callback) => {
    complete = callback;
    return child;
  });
  return { work, child, complete, controller };
}

test("aborting a preflight allows exit traps to finish before settling the node operation", async t => {
  const { work, child, complete, controller } = processFixture(t);
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(child.stdin.read().toString(), "payload");
  let settled = false;
  work.catch(() => { settled = true; });
  controller.abort();
  complete(new Error("AbortError"), "", "");
  await Promise.resolve();
  assert.equal(settled, false);
  child.emit("close");
  await assert.rejects(work, { name: "AbortError" });
  t.mock.timers.tick(10_000);
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("an unresponsive node process is stopped after a finite timeout plus grace", async t => {
  const { work, child, complete, controller } = processFixture(t);
  t.mock.timers.tick(2249);
  assert.equal(child.kill.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await assert.rejects(work, { code: "ETIMEDOUT" });
  complete(null, "too late", "");
  assert.deepEqual(child.kill.mock.calls.map(c => c.arguments), [["SIGKILL"]]);
  assert.ok(child.stdout.destroyed);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("process errors preserve status while stripping argv and redacting credentials in stderr", async t => {
  const { work, complete } = processFixture(t);
  complete(Object.assign(new Error("command token=private"), { code: 28, cmd: "private" }), "partial", "failure token=private");
  await assert.rejects(work, error => {
    assert.equal(error.code, 28);
    assert.equal(error.stdout, "partial");
    assert.ok(error.stderr.startsWith("failure"));
    assert.doesNotMatch(error.message + JSON.stringify(error), /private/);
    return true;
  });
});
