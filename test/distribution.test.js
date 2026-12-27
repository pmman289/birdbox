import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AGENT_ARCHITECTURES } from "../src/agent-release.js";

const source = file => readFile(new URL("../" + file, import.meta.url), "utf8");

test("a source build and a published build use the same controller and Agent version and platform list", async () => {
  const pkg = JSON.parse(await source("package.json"));
  const lock = JSON.parse(await source("package-lock.json"));
  for (const root of [lock, lock.packages[""]]) assert.equal(pkg.version, root.version);
  const dockerfile = await source("Dockerfile");
  assert.equal(dockerfile.match(/^ARG BIRDBOX_VERSION=(.+)$/m)?.[1], pkg.version);
  const versions = [...dockerfile.matchAll(/^FROM .*?@(sha256:[a-f0-9]{64})/gm)];
  assert.equal(versions.length, dockerfile.match(/^FROM /gm).length, "pin all four stages");
  assert.match(dockerfile, /main\.version=\$\{BIRDBOX_VERSION\}/);
  assert.match(dockerfile, /org\.opencontainers\.image\.version="\$\{BIRDBOX_VERSION\}"/);
  // The Agent stage runs the cross-language operation tests before building.
  const fixturePath = "agent/testdata/bird_operations.json";
  assert.ok(JSON.parse(await source(fixturePath)).length > 0);
  const includes = (await source(".dockerignore")).split(/\r?\n/);
  assert.ok(includes.includes("!agent/testdata/") && includes.includes("!" + fixturePath));
  const agentStage = dockerfile.split(" AS agent-build")[1].split(/^FROM /m)[0];
  const copyFixture = agentStage.indexOf("COPY " + fixturePath + " ./testdata/");
  assert.ok(copyFixture >= 0 && copyFixture < agentStage.indexOf("go test ./..."));
  const expected = [...AGENT_ARCHITECTURES].sort();
  const targets = [...dockerfile.matchAll(/\bbuild ([a-z0-9]+) GOARCH=/g)].map(match => match[1]);
  assert.deepEqual(targets.sort(), expected);
  const smoke = await source("scripts/docker-release.sh");
  assert.deepEqual(smoke.match(/\bfor arch in ([a-z0-9 ]+);/)[1].split(" ").sort(), expected);
  assert.deepEqual(smoke.match(/\bexpected="([a-z0-9 ]+)"/)[1].split(" ").sort(), expected);
});

test("Compose examples leave deployment secrets empty and a source build cannot reuse the release tag", async () => {
  const defaults = Object.fromEntries((await source(".env.example")).split("\n")
    .filter(line => /^[A-Z_]+=/.test(line)).map(line => line.split("=")));
  for (const key of ["MYSQL_PASSWORD", "MYSQL_ROOT_PASSWORD", "BIRDBOX_SETUP_TOKEN", "BIRDBOX_METRICS_TOKEN"]) {
    assert.equal(defaults[key], "");
  }
  assert.equal(defaults.BIRDBOX_BIND_ADDRESS, "127.0.0.1");
  assert.equal(defaults.BIRDBOX_TRUST_PROXY, "false");
  const local = await source("compose.build.yml");
  assert.match(local, /image: birdbox-local:\$\{BIRDBOX_LOCAL_TAG:-source\}/);
  assert.doesNotMatch(local, /BIRDBOX_IMAGE_TAG|pmman\/birdbox/);
});
