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
