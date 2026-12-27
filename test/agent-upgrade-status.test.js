import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

import { AgentBroker } from "../src/agent-broker.js";
import { MemoryDatabase } from "../src/database.js";
import { upgradeRoutes } from "../src/http/upgrade-routes.js";
import { REGISTRATION_WAIT_MS, upgradeItem, upgradeJob } from "../packages/contracts/src/agent-upgrades.js";

const key = "agent_upgrade_status";
const turn = () => new Promise(resolve => setImmediate(resolve));
const params = { version: "new", url: "https://controller.invalid/binary", service: "birdbox-agent" };
const node = (nodeId, token, agentVersion = "old") => ({ nodeId, token, agentVersion, protocolVersion: 1, architecture: "amd64" });
const inputs = (...ids) => ids.map(nodeId => ({ nodeId, params }));
const accept = (broker, task, token) => assert.equal(broker.result({
  nodeId: task.nodeId, taskId: task.taskId, ok: true, result: { version: "new", stage: "replaced" },
  stdout: "SENSITIVE_OUTPUT", stderr: "SENSITIVE_DIAGNOSTIC",
}, token), true);

async function initialize(t, database) {
  const broker = new AgentBroker({ database });
  await broker.initialize();
  t.after(() => broker.close());
  return broker;
}

async function connected(t, database = new MemoryDatabase()) {
  const broker = await initialize(t, database);
  const token = await broker.issueToken("edge");
  await broker.register(node("edge", token));
  return { broker, database, token };
}

test("a single 202 acknowledges replacement only, then shows the actual re-registered version", async t => {
  const { broker, token, database } = await connected(t);
  const dir = await mkdtemp(join(tmpdir(), "birdbox-release-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "birdbox-agent-amd64"), "non-executable fixture");
  const app = Fastify();
  t.after(() => app.close());
  await app.register(upgradeRoutes, { agentBroker: broker, agentPublicUrl: "https://example.invalid", agentBinaryPath: dir, appVersion: "new" });
  const request = app.inject({ method: "POST", url: "/api/agent/nodes/edge/upgrade", payload: {} });
  const task = await broker.poll("edge", token, 2000);
  assert.equal(task?.method, "agent.self_upgrade");
  accept(broker, task, token);
  const response = await request;
  assert.equal(response.statusCode, 202, response.body);
  assert.equal(response.json().stage, "replaced");
  assert.equal(response.json().targetVersion, "new");
  assert.equal((await app.inject({ method: "GET", url: "/api/agent/status" })).json().targetVersion, "new");
  const status = async () => (await app.inject({ method: "GET", url: "/api/agent/status" })).json().upgrade;
  const verifying = await status();
  assert.equal(verifying.status, "verifying");
  assert.equal(verifying.result.taskId, task.taskId);
  assert.equal(upgradeItem(verifying), true);
  assert.equal(broker.beginSingleUpgrade(), false);
  const record = await database.readState(key);
  assert.doesNotMatch(JSON.stringify(record.value), /SENSITIVE|https|birdbox-agent|token/i);
  broker.heartbeat("edge", token);
  assert.equal((await status()).status, "verifying");
  assert.equal((await database.readState(key)).revision, record.revision);
  await broker.register(node("edge", token, "old"));
  const failed = await status();
  assert.equal(failed.status, "failed");
  assert.equal(failed.runningVersion, "old");
  assert.match(failed.error, /old.*new/);
  assert.equal(upgradeItem(failed), true);
  await broker.register(node("edge", token, "new"));
  const repeated = await app.inject({ method: "POST", url: "/api/agent/nodes/edge/upgrade", payload: {} });
  assert.equal(repeated.statusCode, 409);
  assert.equal(broker.pendingTasks().length, 0);
  assert.equal(broker.beginSingleUpgrade(), true);
});

test("controller restart resumes only an acknowledged registration wait, skipping queued downloads", async t => {
  const { broker, token, database } = await connected(t);
  const job = broker.startBatchUpgrade(inputs("edge", "next"));
  const task = await broker.poll("edge", token, 1000);
  accept(broker, task, token);
  await turn();
  const waiting = broker.batchUpgradeStatus();
  assert.equal(upgradeJob(waiting, ["edge", "next"]), true);
  assert.equal(waiting.items[0].status, "verifying");
  await broker.upgradeCheckpoint();
  broker.close();
  const restarted = await initialize(t, database);
  assert.equal(restarted.batchUpgradeStatus().id, job.id);
  assert.equal(restarted.beginSingleUpgrade(), false);
  await restarted.register(node("edge", token, "new"));
  await turn();
  const done = restarted.batchUpgradeStatus();
  assert.equal(upgradeJob(done, ["next", "edge"]), true);
  assert.deepEqual(done.items.map(item => item.status), ["success", "skipped"]);
  assert.equal(done.items[0].runningVersion, "new");
  assert.equal(done.items[0].result.stdout, "");
  assert.equal(restarted.pendingTasks().length, 0);
  assert.equal((await database.readState(key)).value.batch.status, "completed");
  const revision = (await database.readState(key)).revision;
  await restarted.register(node("edge", token, "new"));
  assert.equal((await database.readState(key)).revision, revision);
});

test("an interrupted download is not replayed and a later registration cannot forge its receipt", async t => {
  const { broker, token, database } = await connected(t);
  broker.startBatchUpgrade(inputs("edge", "next"));
  assert.equal((await broker.poll("edge", token, 1000)).method, "agent.self_upgrade");
  broker.close();
  const restarted = await initialize(t, database);
  await restarted.register(node("edge", token, "new"));
  const job = restarted.batchUpgradeStatus();
  assert.equal(upgradeJob(job), true);
  assert.deepEqual(job.items.map(item => item.status), ["unconfirmed", "skipped"]);
  assert.equal(restarted.pendingTasks().length, 0);
});

test("a wrong running version after file replacement stops the rest of the batch", async t => {
  const { broker, token, database } = await connected(t);
  const next = await broker.issueToken("next");
  await broker.register(node("next", next));
  broker.startBatchUpgrade(inputs("edge", "next"));
  accept(broker, await broker.poll("edge", token, 1000), token);
  await broker.register(node("edge", token, "wrong"));
  await turn();
  const job = broker.batchUpgradeStatus();
  assert.equal(upgradeJob(job), true);
  assert.deepEqual(job.items.map(item => item.status), ["failed", "skipped"]);
  assert.match(job.items[0].error, /wrong.*new/);
  assert.equal(job.items[1].skipKind, "not_started");
  assert.equal(broker.pendingTasks().length, 0);
  await broker.register(node("edge", token, "new"));
  broker.startBatchUpgrade(inputs("next"));
  accept(broker, await broker.poll("next", next, 1000), next);
  await broker.register(node("next", next, "new"));
  await turn();
  await broker.upgradeCheckpoint();
  broker.close();
  const restarted = await initialize(t, database);
  const [original] = restarted.previousBatchUpgrades();
  assert.equal(original.id, job.id);
  assert.equal(original.items[0].runningVersion, "wrong");
  assert.equal(original.items[1].skipKind, "not_started");
  assert.equal(restarted.batchUpgradeStatus().items[0].status, "success");
  assert.doesNotMatch(JSON.stringify(original), /SENSITIVE|controller.invalid/);
  assert.equal(upgradeItem({ ...original.items[0], skipKind: "current" }), false);
  assert.equal(upgradeItem({ ...original.items[1], skipKind: "external" }), false);
});

test("registration deadline releases the slot without counting success or starting the next node", async t => {
  const { broker, token } = await connected(t);
  const next = await broker.issueToken("next");
  await broker.register(node("next", next));
  broker.startBatchUpgrade(inputs("edge", "next"));
  const task = await broker.poll("edge", token, 1000);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  accept(broker, task, token);
  await turn();
  t.mock.timers.tick(REGISTRATION_WAIT_MS + 1);
  await turn();
  const job = broker.batchUpgradeStatus();
  assert.equal(upgradeJob(job), true);
  assert.deepEqual(job.items.map(item => item.status), ["unconfirmed", "skipped"]);
  assert.match(job.items[0].error, /文件已替换/);
  assert.equal(broker.pendingTasks().length, 0);
  await broker.register(node("edge", token, "new"));
  assert.equal(broker.batchUpgradeStatus().items[0].status, "unconfirmed");
  assert.equal(broker.beginSingleUpgrade(), true);
});

test("a newer installer taking over cannot confirm another process's replacement", async t => {
  const { broker, token } = await connected(t);
  const nextToken = await broker.issueToken("edge", { preserveExisting: true });
  broker.startBatchUpgrade(inputs("edge"));
  accept(broker, await broker.poll("edge", token, 1000), token);
  await broker.register(node("edge", nextToken, "new"));
  await turn();
  assert.equal(broker.batchUpgradeStatus().items[0].status, "unconfirmed");
});

test("incompatible history and failed initial checkpoint both block new dispatch without replacing evidence", async t => {
  const database = new MemoryDatabase();
  await database.createState(key, { version: 999 });
  const bad = await initialize(t, database);
  assert.throws(() => bad.startBatchUpgrade(inputs("edge")), { code: "AGENT_UPGRADE_STATE_UNAVAILABLE" });
  assert.deepEqual((await database.readState(key)).value, { version: 999 });
  const { broker, database: faulty } = await connected(t);
  faulty.mutateState = async () => { throw new Error("fixture"); };
  broker.startBatchUpgrade(inputs("edge"));
  await assert.rejects(broker.upgradeCheckpoint(), { code: "AGENT_UPGRADE_STATE_UNAVAILABLE" });
  assert.equal(broker.pendingTasks().length, 0);
  assert.match(broker.upgradeWarning(), /已暂停/);
});

test("malformed jobs with stale, duplicated, missing or unverified target items never qualify as complete", async t => {
  const { broker, token } = await connected(t);
  broker.startBatchUpgrade(inputs("edge"));
  accept(broker, await broker.poll("edge", token, 1000), token);
  await broker.register(node("edge", token, "new"));
  await turn();
  const job = broker.batchUpgradeStatus();
  assert.equal(job.items[0].status, "success");
  assert.equal(upgradeJob(job, ["edge"]), true);
  const item = job.items[0];
  for (const patch of [
    { result: undefined }, { result: { ...item.result, nodeId: "another" } }, { runningVersion: "old" },
    { runningVersion: null }, { targetVersion: "different" }, { status: "pending" }, { status: "running" },
  ]) assert.equal(upgradeJob({ ...job, items: [{ ...item, ...patch }] }, ["edge"]), false);
  assert.equal(upgradeJob({ ...job, items: [item, item] }), false);
  assert.equal(upgradeJob(job, ["other"]), false);
  assert.equal(upgradeJob({ ...job, items: [] }), false);
});
