import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { controllerSettings } from "../src/controller-settings.js";
import { sessionCookie } from "../src/http/request-session.js";

test("controller settings retain deployment defaults and use explicit paths in isolated environments", () => {
  const defaults = controllerSettings("/app", { NODE_ENV: "production" });
  assert.equal(defaults.host, "0.0.0.0");
  assert.equal(defaults.port, 3000);
  assert.equal(defaults.publicUrl, "http://127.0.0.1:3000");
  assert.equal(defaults.secureCookieSetting, null);
  assert.equal(defaults.trustProxy, false);
  assert.equal(defaults.setupToken, null);
  assert.equal(defaults.agentBinaryPath, "/usr/local/lib/birdbox-agent");
  assert.equal(defaults.controllerSshKeyPath, "/app/data/ssh/id_ed25519");
  assert.equal(defaults.shutdownTimeoutMs, 1_800_000);
  assert.equal(defaults.irrSchedulerIntervalMs, 60_000);
  const configured = controllerSettings("/app", {
    BIRDBOX_DATA_DIR: "/tmp/state", BIRDBOX_PUBLIC_URL: "https://controller.example.net/birdbox///", BIRDBOX_SETUP_TOKEN: "  test-token  ",
    BIRDBOX_IRR_SCHEDULER_INTERVAL_MS: "250", BIRDBOX_SHUTDOWN_TIMEOUT_MS: "30000",
  });
  assert.equal(configured.controllerKnownHostsPath, "/tmp/state/ssh/known_hosts");
  assert.equal(configured.publicUrl, "https://controller.example.net/birdbox");
  assert.equal(configured.secureCookieSetting, true);
  assert.equal(configured.setupToken, "test-token");
  assert.deepEqual(configured.warnings, []);
});

test("listening sockets and advertised endpoints use the correct IPv6 address form", () => {
  for (const input of ["::1", "[::1]", "2001:db8::10", "[2001:db8::10]"]) {
    const { host, publicUrl } = controllerSettings("/app", { BIRDBOX_HOST: input, BIRDBOX_PORT: "8123" });
    assert.equal(host, input.replace(/[\[\]]/g, ""));
    assert.equal(publicUrl, `http://[${host}]:8123`);
  }
  for (const wildcard of ["[::]", "::", "0.0.0.0"]) {
    assert.equal(controllerSettings("/app", { BIRDBOX_HOST: wildcard }).publicUrl, "http://127.0.0.1:3000");
  }
});

test("invalid ports, listen hosts, public endpoints and intervals are rejected during parsing", () => {
  const invalid = {
    HOST: ["", "bad host", "[::1", "localhost:3000", "server/extra", "server?name", "server#frag", "https://host"],
    PORT: ["0", "65536", "-1", "1e3", "0x21", "", "333.4"],
    PUBLIC_URL: ["file:///config", "http://user:pass@example.net", "https://host?query", "http://host/#", "http://[::]:8888", "http://0.0.0.0"],
    SECURE_COOKIE: ["0", "TRUE", "sometimes"], SHUTDOWN_TIMEOUT_MS: ["29999", "1800001"], IRR_SCHEDULER_INTERVAL_MS: ["249", "3600001"],
  };
  for (const [name, values] of Object.entries(invalid)) {
    const key = "BIRDBOX_" + name;
    for (const value of values) {
      assert.throws(() => controllerSettings("/app", { [key]: value }), new RegExp(key), `${key}=${value}`);
    }
  }
});

test("forwarded identity and cookie transport follow the same proxy boundary", async t => {
  for (const [setting, trusted] of [["false", false], ["1", false], ["192.0.2.0/24", false], ["127.0.0.1", true]]) {
    const settings = controllerSettings("/app", { BIRDBOX_TRUST_PROXY: setting });
    if (setting === "1") assert.match(settings.warnings.join(" "), /BIRDBOX_TRUST_PROXY/);
    const app = Fastify({ trustProxy: settings.trustProxy });
    t.after(() => app.close());
    app.get("/", request => ({
      ip: request.ip, cookie: sessionCookie(request, "test", null),
      forced: sessionCookie(request, "test", true), disabled: sessionCookie(request, "test", false),
    }));
    const result = (await app.inject({
      method: "GET", url: "/", remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.4" },
    })).json();
    assert.equal(result.ip, trusted ? "203.0.113.4" : "127.0.0.1");
    assert.equal(result.cookie.includes("; Secure"), trusted);
    assert.match(result.forced, /; Secure/);
    assert.doesNotMatch(result.disabled, /; Secure/);
  }
});
