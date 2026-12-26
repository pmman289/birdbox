import test from "node:test";
import assert from "node:assert/strict";
import { credentialSafeSummary } from "../packages/contracts/src/credential-fields.ts";

import {
  SECRET_PLACEHOLDER,
  redactPayload,
  resolveSubmittedSecrets,
  restoreSecretPlaceholders,
} from "../src/inventory-redaction.ts";

test("redacts nested routing credentials and config previews", () => {
  const source = {
    inventory: {
      sessions: [{ bgp: { password: "bgp-secret", aoKeys: "key 1 { secret \\\"ao-secret\\\"; };" } }],
      rpki: [{ password: "rpki-secret", birdPrivateKey: "/etc/bird/key" }],
    },
    config: 'password "bgp-secret"; secret "ao-secret";',
  };
  const redacted = redactPayload(source);
  assert.equal(redacted.inventory.sessions[0].bgp.password, SECRET_PLACEHOLDER);
  assert.equal(redacted.inventory.rpki[0].birdPrivateKey, SECRET_PLACEHOLDER);
  assert.doesNotMatch(redacted.config, /bgp-secret|ao-secret/);
  assert.equal(source.inventory.sessions[0].bgp.password, "bgp-secret");
});

test("restores redacted secrets by stable resource identity", () => {
  const previous = {
    nodeConfigs: [{ nodeId: "n1", virtualLinks: [{ id: "1.1.1.1", password: "ospf-secret" }] }],
    sessions: [{ id: "s1", bgp: { password: "bgp-secret" } }],
  };
  const incoming = {
    nodeConfigs: [{ nodeId: "n1", virtualLinks: [{ id: "1.1.1.1", password: SECRET_PLACEHOLDER }] }],
    sessions: [{ id: "s1", bgp: { password: SECRET_PLACEHOLDER } }],
  };
  const restored = restoreSecretPlaceholders(incoming, previous);
  assert.equal(restored.nodeConfigs[0].virtualLinks[0].password, "ospf-secret");
  assert.equal(restored.sessions[0].bgp.password, "bgp-secret");
});

test("redacts entire escaped BIRD credentials including key paths", () => {
  const result = redactPayload({ config: String.raw`password "prefix\"secret-suffix"; secret "ao\\secret"; bird private key "/private/key"; remote public key "/remote/key";` });
  assert.equal(result.config, 'password "********"; secret "********"; bird private key "********"; remote public key "********";');
});

test("does not restore a new identified record from an unrelated array position", () => {
  const previous = { links: [{ id: "old", options: { password: "old-secret" } }] };
  const restored = restoreSecretPlaceholders({ links: [{ id: "new", options: { password: SECRET_PLACEHOLDER } }] }, previous);
  assert.equal(restored.links[0].options.password, SECRET_PLACEHOLDER);
});

test("restores virtual-link passwords by Router ID and transit area", () => {
  const previous = { virtualLinks: [
    { id: "192.0.2.2", area: "0.0.0.1", password: "first-secret" },
    { id: "192.0.2.2", area: "0.0.0.2", password: "second-secret" },
  ] };
  const incoming = { virtualLinks: [...previous.virtualLinks].reverse().map((link) => ({ ...link, password: SECRET_PLACEHOLDER })) };
  const restored = restoreSecretPlaceholders(incoming, previous);
  assert.deepEqual(restored.virtualLinks.map((link) => link.password), ["second-secret", "first-secret"]);
});

test("redacts credentials in node configuration diffs and previous configurations", () => {
  const result = redactPayload({ configs: [{ diff: '- password "old-key";\n+ password "new-key";', previousConfig: 'secret "private-key";' }] });
  assert.doesNotMatch(JSON.stringify(result), /old-key|new-key|private-key/);
  assert.match(result.configs[0].diff, /password "\*{8}"/);
});

test("redacts credentials in OSPF structured unified diffs", () => {
 const result = redactPayload({ configs: [{ diff: { unified: '- password "ospf-old";\n+ password "ospf-new";' } }] });
 assert.doesNotMatch(JSON.stringify(result), /ospf-old|ospf-new/);
 assert.match(result.configs[0].diff.unified, /password "\*{8}"/);
});

test("virtual links to the same router from different nodes keep independent credentials", () => {
  const identity = { id: "192.0.2.2", area: "0.0.0.1" };
  const previous = { virtualLinks: [
    { ...identity, nodeId: "one", password: "first-key" },
    { ...identity, nodeId: "two", password: "second-key" },
  ] };
  const reordered = redactPayload({ virtualLinks: [...previous.virtualLinks].reverse() });
  assert.deepEqual(resolveSubmittedSecrets(reordered, previous).virtualLinks.map(link => link.password), ["second-key", "first-key"]);
  reordered.virtualLinks[0].nodeId = "third";
  assert.throws(() => resolveSubmittedSecrets(reordered, previous), { status: 400, code: "CREDENTIAL_SOURCE_MISSING" });
});

test("UI comparisons mask credentials entered locally, including nested endpoint and AO credentials", () => {
  const typed = { links: [{ localOptions: { password: "typed-1" } }], bgp: { aoKeys: "typed-2" }, remotePublicKey: "typed-3", port: 123 };
  const text = credentialSafeSummary(typed);
  assert.doesNotMatch(text, /typed-/);
  assert.deepEqual(JSON.parse(text), redactPayload(typed));
  assert.equal(typed.links[0].localOptions.password, "typed-1");
});

test("a missing record ID never falls back to a named record's password", () => {
  const previous = { links: [{ id: "old", options: { password: "old-secret" } }] };
  const incoming = { links: [{ options: { password: SECRET_PLACEHOLDER } }] };
  assert.throws(() => resolveSubmittedSecrets(incoming, previous), { code: "CREDENTIAL_SOURCE_MISSING" });
});

test("redacts BIRD credential directives split by line breaks and comments", () => {
  const config = [
    "keys {",
    "  key { id 1; secret",
    "    # rotated",
    "    /* shared material */",
    '    "first-sample-key";',
    "  };",
    "};",
    "password /* primary */ 'second-sample-key';",
    "bird private key",
    '  "/example/third-sample-key";',
  ].join("\n");
  const sanitized = redactPayload({ config, previousConfig: config, sessionConfig: config, birdConfig: config });
  for (const value of Object.values(sanitized)) {
    assert.doesNotMatch(value, /sample-key/);
    assert.equal(value.split("\n").length, config.split("\n").length);
    assert.equal(value.split(SECRET_PLACEHOLDER).length, 4);
    assert.match(value, /id 1/);
  }
});

test("comment text cannot absorb the opening quote of a following BIRD credential", () => {
  const input = '# example password "value\npassword "hidden-follows-comment";\nsecret "first-half\nsecond-half";';
  const result = redactPayload({ config: input });
  assert.doesNotMatch(result.config, /hidden-follows-comment|first-half|second-half/);
  assert.equal(result.config.split("\n").length, input.split("\n").length);
  assert.equal(redactPayload(result).config, result.config);
});

test("editable BIRD source has identical API and browser redaction, with exact-source recovery", () => {
  const source = 'password /* rotated */\n "fixture-1";\nsecret "fixture-2";';
  for (const key of ["raw", "bfdOptions", "inlineFilterSource", "source", "value", "custom"]) {
    const original = { [key]: source };
    const masked = redactPayload(original);
    assert.doesNotMatch(JSON.stringify(masked), /fixture-/);
    assert.deepEqual(JSON.parse(credentialSafeSummary(original)), masked);
    assert.deepEqual(resolveSubmittedSecrets(masked, original), original);
    assert.throws(() => resolveSubmittedSecrets(masked, null), { code: "CREDENTIAL_SOURCE_MISSING" });
    assert.throws(() => resolveSubmittedSecrets(masked, masked), { code: "CREDENTIAL_SOURCE_MISSING" });
    assert.throws(() => resolveSubmittedSecrets({ [key]: masked[key] + " # changed" }, original), { code: "CREDENTIAL_SOURCE_MISSING" });
  }
  const harmless = { raw: '# ********\ndescription "********";' };
  assert.deepEqual(resolveSubmittedSecrets(harmless, null), harmless);
});
