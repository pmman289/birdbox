import test from "node:test";
import assert from "node:assert/strict";

import { startTestController } from "./helpers/controller.js";
import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";
import { nodeProcess } from "../src/node-process.js";

const version = "BIRD version 2.17.5\n---BIRDBOX---\n";

async function admin(controller) {
  let cookie = "";
  async function post(url, body, status = 200) {
    const response = await fetch(controller.address + url, {
      method: "POST", headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();
    assert.equal(response.status, status, url + " " + (result.error || ""));
    if (url === "/api/auth/setup") cookie = response.headers.get("set-cookie").split(";", 1)[0];
    return result;
  }
  await post("/api/auth/setup", { password: "fixture-password", confirmation: "fixture-password" }, 201);
  return post;
}

async function register(post, socketPath) {
  const node = { id: "edge", name: "Edge", transport: "agent", socketPath, routerId: "192.0.2.1" };
  const { agentToken } = await post("/api/nodes", node, 201);
  const identity = { nodeId: node.id, token: agentToken };
  await post("/api/agent/register", { ...identity, protocolVersion: 1, agentVersion: "test" });
  return { node, identity };
}

test("a failed initialization or listener closes the owned database exactly once", async t => {
  const database = new MemoryDatabase();
  const closed = t.mock.method(database, "close");
  t.mock.method(database, "initialize", async () => { throw new Error("initialization failed"); });
  await assert.rejects(startTestController(t, { database }), /initialization failed/);
  assert.equal(closed.mock.callCount(), 1);

  const first = await startTestController(t);
  const duplicate = new MemoryDatabase();
  const rejected = t.mock.method(duplicate, "close");
  await assert.rejects(startTestController(t, { database: duplicate, port: first.port }), { code: "EADDRINUSE" });
  assert.equal(rejected.mock.callCount(), 1);
  assert.equal((await fetch(first.address + "/api/health")).status, 200);
});

test("parallel controllers keep SSH identities and Agent queues scoped to their own requests", async t => {
  const observed = [new Set(), new Set()];
  t.mock.method(nodeProcess, "run", async () => assert.fail("isolated controller reached the real transport"));
  const controllers = await Promise.all(observed.map((keys, index) => startTestController(t, {
    adapters: {
      async runNodeProcess(_file, args) {
        assert.equal(args.at(-2), "birdbox@edge" + index + ".example");
        keys.add(args[args.indexOf("-i") + 1]);
        return { stdout: version, stderr: "" };
      },
      async resolveIrr() {
        return { entries: [`192.0.${index}.0/24`], contentHash: "test" };
      },
    },
  })));
  await Promise.all(controllers.map(async (controller, index) => {
    const post = await admin(controller);
    const sshHost = "edge" + index + ".example";
    await post("/api/nodes/test", {
      transport: "ssh", sshHost, sshUser: "birdbox", name: "SSH", routerId: "192.0.2.10",
    });
    assert.deepEqual(observed[index], new Set([controller.settings.controllerSshKeyPath]));
    const irr = await post("/api/defines/irr/resolve", { asSet: "AS-EXAMPLE" });
    assert.deepEqual(irr.entries, [`192.0.${index}.0/24`]);
    const { node, identity } = await register(post, "/run/bird/edge" + index + ".ctl");
    const tested = post("/api/nodes/test", node);
    for (const method of ["bird.access", "bird.inspect", "bird.stage"]) {
      const { task } = await post("/api/agent/tasks/poll", identity);
      assert.equal(task.method, method);
      assert.equal(task.params.socketPath, node.socketPath);
      await post("/api/agent/tasks/" + task.taskId + "/result", {
        ...identity, ok: true, stdout: method === "bird.inspect" ? version : "", stderr: "",
      });
    }
    assert.equal((await tested).ok, true);
  }));
});

test("shutdown drains the active switch, answers idle Agent polls, and closes storage once", async t => {
  const polled = Promise.withResolvers();
  const switching = Promise.withResolvers();
  const release = Promise.withResolvers();
  class ObservedBroker extends AgentBroker {
    poll(...args) {
      const result = super.poll(...args);
      polled.resolve(true);
      return result;
    }
  }
  const controller = await startTestController(t, {
    adapters: {
      createAgentBroker: options => new ObservedBroker(options),
      async runNodeProcess(_file, args) {
        if (args.at(-1).includes("\nswitching=1\n")) {
          switching.resolve(true);
          await release.promise;
        }
        return { stdout: version, stderr: "" };
      },
    },
  });
  const closed = t.mock.method(controller.database, "close");
  const post = await admin(controller);
  const { identity } = await register(post, "/run/bird/edge.ctl");
  const idle = post("/api/agent/tasks/poll", identity);
  assert.equal(await Promise.race([polled.promise, idle]), true, "poll was skipped");

  const adding = post("/api/nodes", {
    transport: "ssh", sshHost: "edge.example", sshUser: "birdbox", name: "SSH", routerId: "192.0.2.10",
  }, 201);
  assert.equal(await Promise.race([switching.promise, adding]), true, "switch was skipped");
  const draining = controller.close();
  try {
    assert.equal(draining, controller.close());
    assert.equal(closed.mock.callCount(), 0);
    const rejected = await post("/api/nodes", { name: "Blocked", transport: "agent", routerId: "192.0.2.11" }, 503);
    assert.match(rejected.error, /正在关闭/);
  } finally {
    release.resolve();
  }
  assert.equal((await adding).deployment.applied, true);
  assert.deepEqual(await idle, { task: null });
  await draining;
  assert.equal(closed.mock.callCount(), 1);
});
