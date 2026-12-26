import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkIncludeNodeAccess, configureManagedSsh, inspectNode, inspectOspfRuntime, inspectProtocolDetails,
  inspectProtocolRoutes, inspectRoutePath, normalizeNode, parseProtocolStatuses, parseRouteDetails,
  runOnNode, saveJsonAtomic,
} from "../src/bird.js";
import { withNodeConnections } from "../src/node-executor.js";
import { nodeProcess } from "../src/node-process.js";

const local = normalizeNode({ id: "local", name: "Lab", transport: "local", routerId: "192.0.2.10" });
const remote = normalizeNode({
  id: "remote", name: "Remote", transport: "ssh", sshHost: "router.example", sshUser: "birdbox",
  sshIdentity: "managed", deploymentMode: "include", routerId: "192.0.2.1",
});

test.beforeEach(t => {
  const denied = t.mock.method(nodeProcess, "run", async () => assert.fail("unexpected default process adapter"));
  t.after(() => assert.equal(denied.mock.callCount(), 0));
});

function remoteFixture(operation, adapter) {
  return withNodeConnections(() => {
    configureManagedSsh({ identityFile: path.join(os.tmpdir(), "identity"), knownHostsFile: path.join(os.tmpdir(), "hosts") });
    return operation();
  }, adapter);
}

function checkSyntax(input) {
  const parsed = spawnSync("/bin/sh", ["-n"], { input, encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
}

test("stdin is separate from command arguments and only known SSH notices are filtered", async () => {
  let payload;
  let command;
  const result = await withNodeConnections(() => runOnNode(local, "read payload", { input: "synthetic-body\n" }), async (_exe, args, _options, input) => {
    command = args.at(-1);
    payload = input;
    return { stdout: "received", stderr: "" };
  });
  assert.deepEqual(result, { ok: true, stdout: "received", stderr: "" });
  assert.equal(payload, "synthetic-body\n");
  assert.doesNotMatch(command, /synthetic-body/);
  let argumentsSeen;
  const failed = await remoteFixture(() => runOnNode(remote, "false"), async (_exe, args) => {
    argumentsSeen = args;
    throw Object.assign(new Error("remote failure"), {
      code: 1, stdout: "actual remote failure", stderr: [
        "Warning: Permanently added 'router.example' (ED25519) to the list of known hosts.",
        "** WARNING: connection is not using a post-quantum key exchange algorithm.",
        '** This session may be vulnerable to "store now, decrypt later" attacks.',
        "** The server may need to be upgraded. See https://openssh.com/pq.html",
        "bash: warning: setlocale: LC_ALL: cannot change locale (en_US.UTF-8): No such file or directory",
        "real error",
      ].join("\r\n"),
    });
  });
  assert.deepEqual(failed, { ok: false, stdout: "actual remote failure", stderr: "real error", code: 1 });
  for (const term of ["ControlMaster=auto", "ControlPersist=300", "IdentitiesOnly=yes", "birdbox@router.example"]) {
    assert.ok(argumentsSeen.includes(term), term);
  }
  assert.ok(argumentsSeen.some(arg => /ControlPath=.*cm-%C/.test(arg)));
});

test("only managed nodes using the same initialized identity can share an SSH master", async () => {
  const calls = [];
  const legacy = normalizeNode({ ...remote, sshIdentity: "default", deploymentMode: "legacy" });
  await withNodeConnections(async () => {
    const credentials = { identityFile: "/tmp/controller/id", knownHostsFile: "/tmp/controller/known_hosts" };
    configureManagedSsh(credentials);
    for (const node of [legacy, remote, remote]) assert.equal((await runOnNode(node, "fixture")).ok, true);
    configureManagedSsh({ ...credentials, identityFile: "/tmp/controller/other" });
    await runOnNode(remote, "fixture");
    configureManagedSsh(credentials);
    await runOnNode(remote, "fixture");
    configureManagedSsh({ ...credentials, identityFile: "/tmp/" + "组".repeat(32) + "/id" });
    await runOnNode(remote, "fixture");
  }, async (_file, args) => {
    calls.push(args);
    return { stdout: "", stderr: "" };
  });
  assert.equal(calls.length, 6);
  const control = calls.map(args => args.find(value => value.startsWith("ControlPath=")));
  assert.equal(calls[0].at(-2), calls[1].at(-2));
  assert.equal(control[0], "ControlPath=none");
  assert.equal(calls[0].includes("-i"), false);
  assert.match(control[1], /^ControlPath=\/tmp\/controller\/[^/]+-cm-%C$/);
  assert.equal(control[1], control[2]);
  assert.notEqual(control[1], control[3]);
  assert.notEqual(control[1], control[4]);
  assert.equal(control[5], "ControlPath=none");
  assert.ok(calls[5].includes("IdentitiesOnly=yes"));
});

test("SSH include access requires the exact active include and a device protocol", async () => {
  let command;
  const result = await remoteFixture(() => checkIncludeNodeAccess(remote), async (_exe, args) => {
    command = args.at(-1);
    throw Object.assign(new Error(), { code: 1, stderr: "BIRD 主配置缺少活动 Include" });
  });
  assert.equal(result.ok, false);
  assert.match(result.stderr, /活动 Include/);
  assert.ok(command.includes("target='" + remote.generatedConfigPath + "'"));
  assert.match(command, /strip_comments/);
  assert.match(command, /缺少活动 protocol device/);
  checkSyntax(command);
});

test("a protocol block ends at any subsequent protocol and an absent target never returns a different protocol", async () => {
  const stdout = [
    "1002-neighbor BGP master4 up", " BGP state: Established",
    "1002-static Static master4 up", " Channel ipv4", " Routes: 99 imported, 0 exported",
  ].join("\n");
  const [status] = parseProtocolStatuses(stdout);
  assert.equal(status.established, true);
  assert.equal(status.imported, null);
  const missing = await withNodeConnections(() => inspectProtocolDetails(local, "missing"), async () => ({ stdout, stderr: "" }));
  assert.equal(missing.ok, false);
  assert.equal(missing.output, "");
  assert.doesNotMatch(missing.error, /neighbor|static/);
});

test("command status markers override a successful transport, legacy responses still work", async () => {
  const payload = "BIRD version 2.17\n---BIRDBOX---\n";
  const inspect = suffix => withNodeConnections(() => inspectNode(local), async () => ({ stdout: payload + suffix, stderr: "" }));
  assert.equal((await inspect("")).reachable, true);
  assert.equal((await inspect("---BIRDBOX-STATUS---\nversion=0\nprotocols=1")).reachable, false);
  assert.match((await inspect("---BIRDBOX-STATUS---\nversion=0")).error, /标记无效/);
  for (const marker of ["", "neighbors=0\nneighbors=0\nv2count=0\nv2routes=0\nv3count=0\nv3routes=0\ninterfaces=0"]) {
    let generated;
    const runtime = await withNodeConnections(() => inspectOspfRuntime(local, { v2: "v2", v3: "v3" }), async (_exe, args) => {
      if (args.at(-1).includes("show ospf neighbors")) generated = args.at(-1);
      return { stdout: "---BIRDBOX-OSPF-STATUS---\n" + marker, stderr: "" };
    });
    assert.equal(runtime.reachable, false);
    assert.match(runtime.error, /标记/);
    assert.equal(generated.match(/-v limit='200'/g).length, 2);
    assert.doesNotMatch(generated, /routes_raw=/);
    checkSyntax(generated);
  }
});

test("route windows keep complete blocks with both legacy and paged responses, including range rows", async () => {
  const rows = ["192.0.2.0/24-28 AS64513", "  first", "198.51.100.0/24-28 AS64514", "  second", "203.0.113.0/24 AS64515"];
  const raw = "Table roa4:\r\n" + rows.join("\r\n");
  const selected = parseRouteDetails(raw, "ipv4", 1, 1);
  assert.equal(selected.truncated, true);
  assert.equal(selected.routes[0].prefix, "198.51.100.0/24-28");
  assert.equal(selected.routes[0].details, "second");
  let command;
  const paged = await remoteFixture(
    () => inspectProtocolRoutes(remote, "example", "ipv4", "export", { table: "roa4", limit: 1, offset: 1 }),
    async (_exe, args) => {
      command = args.at(-1);
      return { stdout: ["---BIRDBOX-ROUTE-PAGED---", "Table roa4:", ...rows.slice(2, 4), "---BIRDBOX-ROUTE-TRUNCATED---"].join("\n"), stderr: "" };
    });
  assert.deepEqual(paged.routes, selected.routes);
  assert.equal(paged.truncated, true);
  assert.match(command, /show route table roa4 export example all/);
  assert.match(command, /read -r status/);
  assert.match(command, /141\)/);
  checkSyntax(command);
});

test("route target validation and cancellation prevent late results escaping their request", async () => {
  const controller = new AbortController();
  let count = 0;
  await withNodeConnections(async () => {
    await assert.rejects(inspectProtocolRoutes(local, "test", "ipv4", "import", { target: "2001:db8::1" }), { status: 400 });
    await assert.rejects(inspectRoutePath(local, "203.0.113.1", controller.signal), { name: "AbortError" });
    await assert.rejects(inspectProtocolRoutes(local, "test", "ipv4", "import", { signal: controller.signal }), { name: "AbortError" });
  }, async () => {
    count++;
    controller.abort();
    return { stdout: "203.0.113.0/24 unicast", stderr: "" };
  });
  assert.equal(count, 1);
});

test("concurrent snapshot writes use private distinct files and discard failed publications", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-json-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "runtime.json");
  const drafts = Array.from({ length: 8 }, (_, i) => ({ index: i, body: "value" + i }));
  await Promise.all(drafts.map(item => saveJsonAtomic(file, item)));
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(saved, drafts[saved.index]);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.mkdir(path.join(directory, "directory"));
  await assert.rejects(saveJsonAtomic(path.join(directory, "directory"), {}));
  assert.deepEqual((await fs.readdir(directory)).sort(), ["directory", "runtime.json"]);
});
