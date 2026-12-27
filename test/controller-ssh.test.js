import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { testIdentity } from "./helpers/test-identity.ts";
import { ControllerSshIdentity } from "../src/controller-ssh.js";

const node = { id: "node", name: "Edge", transport: "ssh", sshIdentity: "managed", sshHost: "edge.example", sshPort: 22 };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-identity-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = {
    sshDirectory: root, identityFile: path.join(root, "id"), knownHostsFile: path.join(root, "known_hosts"),
    store: { read: async () => ({ nodes: [] }) }, runKeygen: t.mock.fn(testIdentity(root)),
  };
  return { root, options, identity: new ControllerSshIdentity(options) };
}

test("initialization publishes a complete private identity and reconstructs a missing public file without rotation", async t => {
  const { root, options, identity } = await fixture(t);
  assert.throws(() => identity.publicKey, /尚未初始化/);
  await identity.initialize();
  assert.match(identity.publicKey, /^ssh-ed25519 \S+ birdbox-controller$/);
  assert.deepEqual(options.runKeygen.mock.calls.map(item => item.arguments[0][0]), ["-q", "-y"]);
  assert.equal((await fs.stat(options.identityFile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(options.knownHostsFile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(root)).mode & 0o777, 0o700);
  await fs.unlink(options.identityFile + ".pub");
  const derive = t.mock.fn(testIdentity(root));
  await new ControllerSshIdentity({ ...options, runKeygen: derive }).initialize();
  assert.deepEqual(derive.mock.calls.map(item => item.arguments[0][0]), ["-y"]);
  assert.equal(await fs.readFile(options.identityFile + ".pub", "utf8"), identity.publicKey + "\n");
});

test("partial key creation leaves no published files and does not expose process diagnostics", async t => {
  const { root, options } = await fixture(t);
  const identity = new ControllerSshIdentity({ ...options, runKeygen: async args => {
    await options.runKeygen(args);
    throw new Error("fixture-only diagnostic");
  } });
  await assert.rejects(identity.initialize(), error => /无法创建/.test(error.message) && !error.message.includes("fixture-only"));
  assert.deepEqual(await fs.readdir(root), []);
});

test("replay verifies each current and previous host for an ID and never accepts an empty key match", async t => {
  const { options, identity } = await fixture(t);
  await identity.initialize();
  options.store.read = async () => ({ nodes: [node] });
  await fs.writeFile(options.knownHostsFile, "synthetic pin");
  const lookup = options.runKeygen;
  const old = { ...node, sshHost: "old.example", sshPort: 2200 };
  await new ControllerSshIdentity({ ...options, runKeygen: lookup }).initialize([old, node]);
  assert.deepEqual(lookup.mock.calls.filter(call => call.arguments[0][0] === "-F").map(call => call.arguments[0][1]),
    ["edge.example", "[old.example]:2200"]);
  const missing = new ControllerSshIdentity({ ...options, runKeygen: args => args[0] === "-F" ? "# comment" : lookup(args) });
  await assert.rejects(missing.initialize([old]), /拒绝重新信任/);
  assert.throws(() => missing.publicKey);
});

test("a missing private key, colliding paths and linked files fail before touching existing identities", async t => {
  const { root, options, identity } = await fixture(t);
  await assert.rejects(identity.initialize([node]), /SSH 私钥缺失/);
  const alias = new ControllerSshIdentity({ ...options, knownHostsFile: options.identityFile + ".pub" });
  await assert.rejects(alias.initialize(), /不同路径/);
  const unrelated = path.join(root, "file");
  await fs.writeFile(unrelated, "unrelated", { mode: 0o640 });
  // Make the sentinel independent of the release environment’s umask.
  await fs.chmod(unrelated, 0o640);
  await fs.symlink(unrelated, options.identityFile + ".pub");
  await assert.rejects(identity.initialize(), /符号链接/);
  await fs.unlink(options.identityFile + ".pub");
  await fs.link(unrelated, options.identityFile);
  await assert.rejects(identity.initialize(), /硬链接/);
  assert.equal((await fs.stat(unrelated)).mode & 0o777, 0o640);
  assert.equal(await fs.readFile(unrelated, "utf8"), "unrelated");
});
