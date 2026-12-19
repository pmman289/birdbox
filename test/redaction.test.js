import test from "node:test";
import assert from "node:assert/strict";
import { ChangeEventLog } from "../src/change-event-log.js";
import { redactPayload } from "../src/inventory-redaction.js";
import { logger } from "../src/logger.js";
import { AuditWriter, MetricsRegistry } from "../src/observability.js";
import { MemoryDatabase } from "../src/database.js";

test("credential-bearing configuration errors stay private in logs, events and API diagnostics", t => {
  const entries = [];
  t.mock.method(console, "warn", line => entries.push(JSON.parse(line)));
  const diagnostics = [
    String.raw`bad password "first\"hidden-1"; secret 'hidden-2';`,
    'bad password "hidden-3',
    'Authorization: Bearer hidden-4\nCookie: birdbox_session=hidden-5; Path=/',
    'BIRDBOX_AGENT_TOKEN="hidden-6" token=hidden-7, end',
    'cannot fetch https://example.org/api/nodes/setup-script/hidden-8?token=hidden-9',
    '{"password":"hidden-10 with spaces","token":"hidden-11"}',
  ];
  const text = diagnostics.join("\n");
  logger.warn(text, { stderr: text, authorization: "hidden-12", cookie: "hidden-13" });
  const log = new ChangeEventLog();
  const event = log.add("error", text);
  const response = redactPayload({ message: text, stderr: text, stdout: text, errors: diagnostics, error: text, events: [event] });
  for (const value of [entries, log.list(), response]) {
    assert.doesNotMatch(JSON.stringify(value), /hidden-\d+/);
    assert.match(JSON.stringify(value), /cannot fetch/);
  }
  event.message = "mutated";
  log.list()[0].message = "also mutated";
  assert.match(log.list()[0].message, /cannot fetch/);
});

test("setup deliveries remain usable only in their designated response fields", async () => {
  const url = "/api/nodes/setup-script/hidden-secret";
  const issued = { setupScriptUrl: url, script: "BIRDBOX_AGENT_TOKEN=hidden-agent", agentToken: "hidden-agent" };
  assert.deepEqual(redactPayload(issued), issued);
  const database = new MemoryDatabase();
  const writer = new AuditWriter(database);
  writer.record({ requestId: "1", path: url, method: "GET", actor: "admin", status: 200, outcome: "success",
    remoteAddress: null, userAgent: "Bearer hidden-token", detail: 'password "hidden-password";' });
  await writer.flush();
  assert.doesNotMatch(JSON.stringify(await database.listAuditEvents()), /hidden-/);
  const metrics = new MetricsRegistry();
  metrics.observeRequest("GET", url, 404, 10);
  assert.doesNotMatch(metrics.render(), /hidden-secret/);
});
