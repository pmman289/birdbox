import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AuthStore } from "../src/auth.js";
import { MemoryDatabase } from "../src/database.js";
import { createHttpApplication } from "../src/http/application.js";

async function createFixture(t, setupToken = null) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "birdbox-auth-http-"));
  const database = new MemoryDatabase();
  const authStore = new AuthStore({ database, dataDir });
  await authStore.initialize();
  const app = await createHttpApplication({
    publicDirectory: path.resolve("public"), appVersion: "test", database,
    authStore, setupToken, secureCookieSetting: true, mutationService: {}, agentBroker: {},
    loadDashboard: async () => ({ node: null }), addEvent: () => {}, getEvents: () => [],
  });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const request = (method, url, cookie = "", payload) => app.inject({
    method, url, headers: { host: "controller.test", cookie }, payload,
  });
  return { request, database, authStore };
}

function cookieFrom(response) {
  const header = response.headers["set-cookie"];
  assert.match(header, /^birdbox_session=.+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  assert.equal(response.headers["cache-control"], "no-store");
  return header.split(";")[0];
}

test("a late authentication failure cannot clear the cookie issued by a newer login", async t => {
  const { request, authStore } = await createFixture(t);
  const password = "app-injection-example";
  const original = await authStore.setup(password, password);
  await authStore.logout(original);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const check = authStore.isAuthenticated.bind(authStore);
  t.mock.method(authStore, "isAuthenticated", async token => {
    const valid = await check(token);
    if (token === original) {
      started.resolve();
      await resume.promise;
    }
    return valid;
  });
  const prior = Promise.resolve(request("GET", "/api/dashboard", "birdbox_session=" + original));
  await started.promise;
  const login = await request("POST", "/api/auth/login", "", { password }).finally(resume.resolve);
  const late = await prior;
  assert.equal(late.statusCode, 401);
  assert.equal(late.json().code, "AUTH_REQUIRED");
  assert.equal(late.headers["set-cookie"], undefined);
  assert.equal((await request("GET", "/api/dashboard", cookieFrom(login))).statusCode, 200);
});

test("per-controller setup, password rotation and explicit revocation preserve session boundaries", async t => {
  const setupToken = "test-bootstrap-only";
  const { request, database } = await createFixture(t, setupToken);
  const status = await request("GET", "/api/auth/status");
  assert.equal(status.json().setupTokenRequired, true);
  assert.equal(status.body.includes(setupToken), false);
  const password = "password-one-example";
  const setup = { password, confirmation: password };
  for (const invalid of [undefined, "wrong", [setupToken]]) {
    const response = await request("POST", "/api/auth/setup", "", { ...setup, setupToken: invalid });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, "SETUP_TOKEN_INVALID");
  }
  const weak = await request("POST", "/api/auth/setup", "", { password: "short", confirmation: "short", setupToken });
  assert.equal(weak.statusCode, 400);
  const first = cookieFrom(await request("POST", "/api/auth/setup", "", { ...setup, setupToken }));
  const second = cookieFrom(await request("POST", "/api/auth/login", "", { password }));
  assert.notEqual(first, second);
  const sessions = (await request("GET", "/api/auth/sessions", second)).json().sessions;
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter(session => session.current).length, 1);
  const changed = "password-two-example";
  const rotated = cookieFrom(await request("POST", "/api/auth/password", first, {
    currentPassword: password, password: changed, confirmation: changed,
  }));
  for (const cookie of [first, second]) {
    assert.equal((await request("GET", "/api/auth/sessions", cookie)).statusCode, 401);
  }
  assert.equal((await request("POST", "/api/auth/login", "", { password })).statusCode, 401);
  const next = cookieFrom(await request("POST", "/api/auth/login", "", { password: changed }));
  const others = await request("DELETE", "/api/auth/sessions", rotated);
  assert.equal(others.json().revoked, 1);
  assert.equal(others.headers["set-cookie"], undefined);
  assert.equal((await request("GET", "/api/dashboard", next)).statusCode, 401);
  const [current] = (await request("GET", "/api/auth/sessions", rotated)).json().sessions;
  const revoked = await request("DELETE", "/api/auth/sessions/" + current.id, rotated);
  assert.equal(revoked.json().current, true);
  assert.match(revoked.headers["set-cookie"], /Max-Age=0; Secure$/);
  const final = cookieFrom(await request("POST", "/api/auth/login", "", { password: changed }));
  assert.match((await request("POST", "/api/auth/logout", final)).headers["set-cookie"], /Max-Age=0; Secure$/);
  assert.equal((await request("GET", "/api/auth/status", final)).json().authenticated, false);
  await new Promise(resolve => setImmediate(resolve));
  const events = await database.listAuditEvents(50);
  assert.equal(events.find(event => event.path === "/api/auth/logout")?.actor, "admin");
  for (const secret of [setupToken, password, changed, final.split("=")[1]]) {
    assert.equal(JSON.stringify(events).includes(secret), false);
  }
});

test("the setup, login and password receipts use the committed session without a second status query", async t => {
  const { request, authStore } = await createFixture(t);
  const password = "initial-test-password", next = "changed-test-password";
  const read = t.mock.method(authStore, "status", async () => { throw new Error("unavailable"); });
  const setup = await request("POST", "/api/auth/setup", "", { password, confirmation: password });
  assert.equal(setup.statusCode, 201);
  const login = await request("POST", "/api/auth/login", "", { password });
  const change = await request("POST", "/api/auth/password", cookieFrom(login), {
    currentPassword: password, password: next, confirmation: next,
  });
  assert.equal(change.statusCode, 200);
  for (const response of [setup, login, change]) {
    assert.deepEqual(response.json(), {
      ok: true, configured: true, authenticated: true, username: "admin", singleSession: false,
    });
    cookieFrom(response);
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal((await request("GET", "/api/auth/sessions", cookieFrom(change))).statusCode, 200);
});

function loseAuthReceipt(t, database, afterCommit = async () => {}) {
  const mutate = database.mutateState.bind(database);
  let calls = 0;
  t.mock.method(database, "mutateState", async (...args) => {
    const result = await mutate(...args);
    if (args[0] === "auth" && ++calls === 1) {
      await afterCommit(result);
      throw new Error("private lost commit detail");
    }
    return result;
  });
  return () => calls;
}

test("a lost password receipt confirms one write under lock and returns only the rotated cookie", async t => {
  const { request, database, authStore } = await createFixture(t);
  const currentPassword = "before-rotation-test", password = "after-rotation-test";
  const old = await authStore.setup(currentPassword, currentPassword);
  const count = loseAuthReceipt(t, database);
  const read = t.mock.method(database, "readState");
  const changed = await request("POST", "/api/auth/password", "birdbox_session=" + old, {
    currentPassword, password, confirmation: password,
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(count(), 1);
  assert.equal(read.mock.calls.filter(c => c.arguments[0] === "auth" && c.arguments[1]?.waitForWriter).length, 1);
  assert.equal(await authStore.isAuthenticated(old), false);
  assert.equal((await request("GET", "/api/auth/sessions", cookieFrom(changed))).json().sessions.length, 1);
});

test("another login during confirmation cannot steal the new session or cause a replay", async t => {
  const { request, database, authStore } = await createFixture(t);
  const password = "auth-parallel-example";
  await authStore.setup(password, password);
  let other;
  const count = loseAuthReceipt(t, database, async () => { other = await authStore.login(password); });
  const response = await request("POST", "/api/auth/login", "", { password });
  assert.equal(response.statusCode, 200);
  assert.equal(count(), 2);
  assert.notEqual(cookieFrom(response), "birdbox_session=" + other);
  assert.equal(await authStore.isAuthenticated(other), true);
  assert.equal((await request("GET", "/api/auth/sessions", cookieFrom(response))).json().sessions.length, 3);
});

test("an unconfirmed setup or a concurrently revoked session never issues a cookie or retries", async t => {
  for (const scenario of ["unavailable", "revoked"]) {
    const { request, database, authStore } = await createFixture(t);
    const password = "auth-uncertain-example";
    const read = database.readState.bind(database);
    const count = loseAuthReceipt(t, database, async result => {
      if (scenario === "revoked") await authStore.logout(result.result);
      else t.mock.method(database, "readState", async (key, options) => {
        if (options?.waitForWriter) throw new Error("private read detail");
        return read(key, options);
      });
    });
    const response = await request("POST", "/api/auth/setup", "", { password, confirmation: password });
    assert.equal(response.statusCode, 503, scenario);
    assert.equal(response.json().code, "AUTH_COMMIT_OUTCOME_UNKNOWN");
    assert.doesNotMatch(response.body, /private|auth-uncertain-example/);
    assert.equal(response.headers["set-cookie"], undefined);
    assert.equal(count(), scenario === "revoked" ? 2 : 1);
    assert.equal((await read("auth")).value.sessions.length, scenario === "revoked" ? 0 : 1);
  }
});

test("a known rollback returns the original failure and an invalid readback stays unconfirmed", async t => {
  const { database, authStore } = await createFixture(t);
  const password = "auth-rollback-example";
  const token = await authStore.setup(password, password);
  const before = await database.readState("auth");
  const rollback = new Error("transaction failed");
  const intercept = t.mock.method(database, "mutateState", async (_key, _initial, mutate) => {
    await mutate(structuredClone(before.value), before.revision);
    throw rollback;
  });
  await assert.rejects(authStore.logout(token), error => error === rollback);
  assert.deepEqual(await database.readState("auth"), before);
  intercept.mock.restore();

  const read = database.readState.bind(database);
  loseAuthReceipt(t, database);
  t.mock.method(database, "readState", async (key, options) => {
    if (options?.waitForWriter) return { revision: before.revision + 1, value: { sessions: null } };
    return read(key, options);
  });
  await assert.rejects(authStore.login(password), { code: "AUTH_COMMIT_OUTCOME_UNKNOWN" });
});
