import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildAgentUpgradeParams, normalizeAgentArch } from "../src/agent-release.js";

test("normalizes every published Agent architecture without an amd64 fallback", () => {
  const expected = new Map([
    ["x86_64", "amd64"], ["aarch64", "arm64"], ["armv7l", "arm"],
    ["armv6l", "armv6"], ["armv5l", "armv5"], ["mips", "mips"],
    ["mipsel", "mipsle"], ["mips64", "mips64"], ["mips64el", "mips64le"],
    ["riscv64", "riscv64"],
  ]);
  for (const [input, output] of expected) assert.equal(normalizeAgentArch(input), output);
  assert.equal(normalizeAgentArch("unknown-cpu"), null);
  assert.equal(normalizeAgentArch(""), null);
});

test("builds fixed Agent upgrade parameters from the registered architecture", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "birdbox-agent-release-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "birdbox-agent-armv6"), "agent-armv6\n");
  const params = await buildAgentUpgradeParams({
    architecture: "armv6l",
    publicUrl: "https://controller.example/",
    binaryBase: directory,
    version: "test-version",
  });
  assert.match(String(params.url), /arch=armv6/);
  assert.equal(params.targetPath, "/usr/local/bin/birdbox-agent");
  assert.equal(params.service, "birdbox-agent");
  assert.equal(params.version, "test-version");
  assert.match(String(params.sha256), /^[0-9a-f]{64}$/);
  await assert.rejects(
    () => buildAgentUpgradeParams({ architecture: "unknown", publicUrl: "https://controller.example", binaryBase: directory, version: "test" }),
    (error) => error?.code === "AGENT_ARCH_UNSUPPORTED" && error?.status === 409,
  );
});

test("release checks are coalesced and replacing the same size and mtime never returns an old digest", async t => {
  const { promises: fs } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { agentBinaryDigest } = await import("../src/agent-release.ts");
  const directory = await mkdtemp(path.join(os.tmpdir(), "birdbox-agent-digest-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "release");
  const timestamp = new Date(1_700_000_000_000);
  const bytes = Buffer.alloc(1024 * 1024 + 1, 0x32);
  const hash = () => createHash("sha256").update(bytes).digest("hex");
  await writeFile(file, bytes);
  await fs.utimes(file, timestamp, timestamp);
  const open = fs.open.bind(fs);
  const reads = t.mock.method(fs, "open", open);
  const receipts = await Promise.all(Array.from({ length: 36 }, () => agentBinaryDigest(file)));
  assert.deepEqual(new Set(receipts), new Set([hash()]));
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  bytes[bytes.length - 1] = 0x45;
  await writeFile(file + ".next", bytes);
  await fs.utimes(file + ".next", timestamp, timestamp);
  await fs.rename(file + ".next", file);
  assert.notEqual(hash(), receipts[0]);
  assert.equal(await agentBinaryDigest(file), hash());
  await fs.truncate(file, 128 * 1024 * 1024 + 1);
  await assert.rejects(agentBinaryDigest(file), { code: "AGENT_RELEASE_INVALID" });
  await fs.truncate(file, 0);
  await assert.rejects(agentBinaryDigest(file), { code: "AGENT_RELEASE_INVALID" });
  await assert.rejects(agentBinaryDigest(directory), { code: "AGENT_RELEASE_INVALID" });
});

test("changing an artifact during its read invalidates only that receipt and permits retry", async t => {
  const { promises: fs } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { agentBinaryDigest } = await import("../src/agent-release.ts");
  const directory = await mkdtemp(path.join(os.tmpdir(), "birdbox-agent-reread-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "fixture");
  await writeFile(file, "before");
  const open = fs.open.bind(fs);
  let replaced = false;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args);
    if (args[0] === file && !replaced) {
      const read = handle.read.bind(handle);
      handle.read = async (...parameters) => {
        const result = await read(...parameters);
        replaced = true;
        await writeFile(file, "after");
        return result;
      };
    }
    return handle;
  });
  await assert.rejects(agentBinaryDigest(file), { code: "AGENT_RELEASE_CHANGED" });
  assert.equal(await agentBinaryDigest(file), createHash("sha256").update("after").digest("hex"));
});
