import assert from "node:assert/strict";
import { randomBytes, scrypt } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { AuthStore } from "../src/auth.js";
import { PasswordService, needsPasswordUpgrade } from "../src/auth-password.js";
import { MemoryDatabase } from "../src/database.js";
import { validateStoredState } from "../src/auth-state.js";

const password = "temporary-fixture-admin";
async function fixture(t, extra = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-auth-integrity-"));
  t.after(() => fs.rm(dataDir, { force: true, recursive: true }));
  const options = { dataDir, database: new MemoryDatabase(), legacyImportStateKey: "marker", ...extra };
  return { auth: new AuthStore(options), options, database: options.database, file: path.join(dataDir, "auth.json") };
}

async function oldAccount() {
  const salt = randomBytes(16);
  const hash = await promisify(scrypt)(password, salt, 64, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return {
    username: "admin", version: 1, configured: true, session: null,
    password: { algorithm: "scrypt", salt: salt.toString("base64"), hash: hash.toString("base64") },
  };
}

test("an interrupted auth import cannot advance its marker and a lost commit receipt is reconciled", async t => {
  const { auth, database, options, file } = await fixture(t);
  const account = await oldAccount();
  await fs.writeFile(file, JSON.stringify(account));
  const commit = database.replaceState.bind(database);
  let stage = "fail";
  const replace = t.mock.method(database, "replaceState", async (...args) => {
    assert.equal(args[0], "auth");
    assert.equal(args[3].key, "marker");
    if (stage === "fail") throw new Error("interrupted");
    await commit(...args);
    throw new Error("lost acknowledgement");
  });
  await assert.rejects(auth.initialize(), /interrupted/);
  assert.equal((await database.readState("marker")).value.completed, false);
  assert.equal((await database.readState("auth")).value.configured, false);
  stage = "commit";
  await Promise.all([auth.initialize(), auth.initialize()]);
  assert.equal((await database.readState("marker")).value.completed, true);
  assert.equal((await database.readState("auth")).value.configured, true);
  assert.equal(replace.mock.callCount(), 2);
  replace.mock.restore();
  await fs.writeFile(file, "unreadable");
  const restarted = new AuthStore(options);
  assert.equal(await restarted.login("incorrect password"), null);
  assert.equal((await database.readState("auth")).value.password.params, undefined);
  const token = await restarted.login(password);
  assert.ok(await restarted.isAuthenticated(token));
  const saved = (await database.readState("auth")).value;
  assert.ok(saved.password.params);
  assert.equal(needsPasswordUpgrade(saved.password), false);
  assert.ok(await auth.isAuthenticated(token));
  const tuned = { ...saved.password, params: { ...saved.password.params, N: 65536, maxmem: 128 * 1024 * 1024 } };
  assert.equal(needsPasswordUpgrade(tuned), false);
});

test("corrupt or contradictory auth data cannot reopen setup or erase the source", async t => {
  const { auth, file, database } = await fixture(t);
  const damaged = { ...await oldAccount(), configured: false };
  await fs.writeFile(file, JSON.stringify(damaged));
  await assert.rejects(auth.setup(password, password), /未配置/);
  assert.equal((await database.readState("marker")).value.completed, false);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), damaged);
  await fs.writeFile(file, "partial record containing a private value");
  await assert.rejects(auth.initialize(), error => !error.message.includes("private value") && /JSON/.test(error.message));
  await fs.truncate(file, 1024 * 1024 + 1);
  await assert.rejects(auth.initialize(), /过大/);
  await fs.rm(file);
  await auth.initialize();
  assert.equal(await auth.isConfigured(), false);
  for (const invalid of [
    { version: 2, configured: false, sessions: [{}] },
    { ...damaged, configured: "false" }, { ...damaged, version: 3 },
    { ...damaged, configured: true, password: { ...damaged.password, params: {} } },
    { ...damaged, configured: true, password: { ...damaged.password, params: { N: 32768, r: 8, p: 3, maxmem: 1024 } } },
  ]) assert.throws(() => validateStoredState(invalid), /认证/);
});

test("competing setup transactions pick exactly one account and password changes reject stale logins", async t => {
  const { auth, database, options } = await fixture(t);
  const second = new AuthStore(options);
  const results = await Promise.allSettled([auth.setup(password, password), second.setup(password, password)]);
  const accepted = results.filter(item => item.status === "fulfilled");
  assert.equal(accepted.length, 1);
  assert.equal(results.find(item => item.status === "rejected").reason.code, "AUTH_ALREADY_CONFIGURED");
  const token = accepted[0].value;
  const replacement = "updated-fixture-password";
  await assert.rejects(auth.changePassword(token, [password], replacement, replacement), { code: "CURRENT_PASSWORD_INVALID" });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const mutate = database.mutateState.bind(database);
  let queued = true;
  t.mock.method(database, "mutateState", async (...args) => {
    if (queued) { queued = false; entered.resolve(); await release.promise; }
    return mutate(...args);
  });
  const pending = auth.login(password);
  await entered.promise;
  const newToken = await second.changePassword(token, password, replacement, replacement);
  release.resolve();
  assert.equal(await pending, null);
  assert.equal(await second.isAuthenticated(token), false);
  assert.equal(await auth.isAuthenticated(newToken), true);
  assert.equal((await auth.listSessions(newToken)).length, 1);
});

test("expired sessions are cleaned once without churning revisions on subsequent reads", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { auth, database } = await fixture(t, { sessionTtlMs: 5_000 });
  const token = await auth.setup(password, password);
  t.mock.timers.tick(4_999);
  assert.equal(await auth.isAuthenticated(token), true);
  const before = await database.readState("auth");
  t.mock.timers.tick(1);
  assert.deepEqual(await Promise.all(Array.from({ length: 16 }, () => auth.isAuthenticated(token))), Array(16).fill(false));
  await assert.rejects(auth.listSessions(token), { code: "AUTH_REQUIRED" });
  const after = await database.readState("auth");
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.value.sessions, []);
  assert.equal(await auth.isConfigured(), true);
});

test("password work is bounded even across clients and frees capacity after a derivation failure", async () => {
  const gate = Promise.withResolvers();
  let active = 0, peak = 0, attempts = 0;
  const service = new PasswordService(async () => {
    const index = ++attempts;
    peak = Math.max(peak, ++active);
    try {
      await gate.promise;
      if (index === 1) throw new Error("unavailable");
      return Buffer.alloc(64);
    } finally { active--; }
  });
  const tasks = Array.from({ length: 18 }, () => service.create(password));
  await setImmediate();
  assert.equal(active, 2);
  await assert.rejects(service.create(password), { code: "AUTH_BUSY", status: 503 });
  gate.resolve();
  const results = await Promise.allSettled(tasks);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 17);
  assert.equal(results[0].reason.code, "AUTH_UNAVAILABLE");
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.ok(await service.create(password));
});
