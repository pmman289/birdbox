import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

// The legacy runtime reads its paths once on import. Establish explicit,
// private locations before loading any controller module in this test file.
const root = mkdtempSync(path.join(os.tmpdir(), "birdbox-node-fixture-"));
const isolated = {
  BIRDBOX_RUNTIME_DIR: path.join(root, "runtime"),
  BIRDBOX_SOCKET_PATH: path.join(root, "runtime/bird.ctl"),
  BIRDBOX_PID_PATH: path.join(root, "runtime/bird.pid"),
};
const saved = new Map(Object.keys(isolated).map(name => [name, process.env[name]]));
Object.assign(process.env, isolated);
after(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fs.rm(root, { recursive: true, force: true });
});
const { startTestController } = await import("./controller.js");
const { nodeProcess } = await import("../../src/node-process.js");
const { RUNTIME } = await import("../../src/bird-normalize-common.js");

/** Exercise the actual controller lifecycle with private state and Fastify
 * injection. Capture the owning controller's per-request adapters at bind. */
export async function nodeController(t, { inventory, database, respond, createAgentBroker } = {}) {
  assert.equal(RUNTIME.baseDir, isolated.BIRDBOX_RUNTIME_DIR);
  assert.equal(RUNTIME.configPath, path.join(isolated.BIRDBOX_RUNTIME_DIR, "bird.conf"));
  assert.equal(RUNTIME.socketPath, isolated.BIRDBOX_SOCKET_PATH);
  assert.equal(RUNTIME.pidPath, isolated.BIRDBOX_PID_PATH);
  const calls = [];
  const denied = t.mock.method(nodeProcess, "run", async () => assert.fail("request escaped the isolated process adapter"));
  t.after(() => assert.equal(denied.mock.callCount(), 0, "requests must never reach the OS process adapter"));
  let inject;
  const controller = await startTestController(t, {
    inventory, database,
    adapters: {
      createAgentBroker,
      async bindHttp(app) {
        const scope = AsyncLocalStorage.snapshot();
        // inject returns a lazy chain. Await it inside the captured context
        // so request processing always uses this controller's fake adapter.
        inject = request => scope(async () => await app.inject(request));
        return "http://127.0.0.1:0";
      },
      async runNodeProcess(executable, args, options, input) {
        const call = { executable, args, options, input, command: args.at(-1) };
        calls.push(call);
        const answer = await respond?.(call);
        if (answer) return { stdout: "", stderr: "", ...answer };
        if (call.command.includes("---BIRDBOX---")) return {
          stdout: "BIRD version 2.17.5\n---BIRDBOX---\n---BIRDBOX-STATUS---\nversion=0\nprotocols=0\n", stderr: "",
        };
        return { stdout: "", stderr: "" };
      },
    },
  });
  let cookie;
  async function request(method, url, payload) {
    const res = await inject({ method, url, payload, headers: cookie ? { cookie } : {} });
    return { status: res.statusCode, body: res.body ? res.json() : null, headers: res.headers };
  }
  const password = "isolated-controller-test";
  const setup = await request("POST", "/api/auth/setup", { password, confirmation: password });
  assert.equal(setup.status, 201, JSON.stringify(setup.body));
  cookie = setup.headers["set-cookie"].split(";", 1)[0];
  return { ...controller, request, calls };
}
