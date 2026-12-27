import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import { DeploymentService } from "../src/deployment-service.js";
import { SshTargets, sshFileLocks } from "../src/ssh-targets.js";
import { configBundleForNode } from "../src/inventory-domain.js";
import { birdFileTransaction } from "../src/bird-file-transaction.js";
import { ACTIVE_BIRD_INCLUDE_AWK } from "../src/bird-include.js";
import { validateInventory } from "../src/bird.js";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import { nodeProcess } from "../src/node-process.js";
import { withNodeConnections } from "../src/node-executor.js";
import { setupResourceApi } from "./helpers/resource-api.js";
import {
  applyStagedConfig, rollbackNode, stageAndValidate, configureManagedSsh, normalizeNode, RUNTIME,
} from "../src/bird.js";

const node = normalizeNode({ id: "local", name: "Local", transport: "local", routerId: "192.0.2.1" });

for (const transport of ["local", "ssh"]) {
  test(`legacy ${transport} guards the live instance before switching and during reload, recovery and rollback`, () => {
    const legacy = normalizeNode({ ...node, transport, sshHost: "router.example", deploymentMode: "legacy" });
    const socket = `'${RUNTIME.socketPath}'`, pid = `'${RUNTIME.pidPath}'`;
    for (const action of ["apply", "rollback"]) {
      for (const id of ["", "guarded-deployment"]) {
        const script = birdFileTransaction(legacy, { main: "router id 192.0.2.1;", resources: [] }, action, id);
        const parsed = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
        assert.equal(parsed.status, 0, parsed.stderr);
        assert.ok(!script.split("\n").some(line => /\brm\b/.test(line) && (line.includes(socket) || line.includes(pid))));
        const guard = script.indexOf("\ncheck_legacy_instance || exit 1\n");
        const split = script.indexOf(`if awk -v target='${RUNTIME.configPath}.agent.conf' '${ACTIVE_BIRD_INCLUDE_AWK}' '${RUNTIME.configPath}'`);
        assert.ok(split > script.indexOf("flock -n 9") && split < guard);
        assert.match(script.slice(split, guard), /拒绝整文件覆盖[^\n]*\n\s+exit 1\s+else\s+test "\$\?" -eq 1/);
        assert.ok(guard > script.indexOf("trap finish 0"));
        assert.ok(guard < script.indexOf('do save_path "$active"'));
        assert.ok(guard < script.indexOf("\nswitching=1\n"));
        const probe = script.slice(script.indexOf("check_legacy_instance()"), script.indexOf("reload_bird()"));
        assert.ok(probe.includes('[ ! -x "$runtime_dir" ]'));
        assert.ok(probe.includes(`[ -L ${socket} ] || [ -L ${pid} ]`));
        assert.ok(probe.includes(`[ -e ${pid} ] && [ ! -f ${pid} ]`));
        assert.ok(probe.includes(`if [ -S ${socket} ]; then`));
        assert.match(probe, /'show status'[^\n]+\|\| \{[^}]+return 1[^}]*\}\s+legacy_state=running/);
        assert.ok(probe.includes(`[ -e ${socket} ] || [ -e ${pid} ]`));
        assert.match(probe, /\[ "\$legacy_state" = running \] \|\| \[ "\$legacy_state" = starting \][\s\S]*?return 1\s+else\s+legacy_state=stopped/);
        assert.match(script, /reload_bird\(\) \{\s+check_legacy_instance \|\| return 1/);
        assert.match(script, /reload_bird recovery >\/dev\/null \|\| \{ restored=0/);
        assert.ok(script.includes(`birdc -s ${socket} configure`));
        assert.ok(script.includes(`birdc -s ${socket} down`));
        assert.equal(script.match(/\bbird -c /g)?.length, 1);
        assert.match(script, /!= recovery \]; then\s+legacy_state=starting\s+bird -c "\$main" .*9<&-/);
      }
    }
  });

  test(`legacy ${transport} never targets the default Socket when the saved instance differs`, () => {
    const legacy = normalizeNode({ ...node, transport, sshHost: "router.example", socketPath: "/run/other.ctl" });
    for (const action of ["apply", "rollback"]) {
      const script = birdFileTransaction(legacy, { main: "router id 192.0.2.1;", resources: [] }, action, "mismatch");
      const parsed = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.doesNotMatch(script, /\bbirdc? -[cs] /);
      assert.match(script, /BIRDBOX_SOCKET_PATH[^\n]*\n  return 1/);
      assert.ok(script.includes("check_legacy_instance || exit 1"));
    }
  });

  test(`legacy ${transport} remains readable after a runtime path change but cannot stage, apply or recover against another instance`, async t => {
    const denied = t.mock.method(nodeProcess, "run", async () => assert.fail("unexpected default process adapter"));
    t.after(() => assert.equal(denied.mock.callCount(), 0));
    const calls = [];
    const legacy = normalizeNode({ ...node, transport, sshHost: "router.example", deploymentMode: "legacy" });
    for (const [change, setting] of [
      [{ generatedConfigPath: "/srv/previous-runtime/bird.conf" }, "BIRDBOX_RUNTIME_DIR"],
      [{ socketPath: "/run/previous.ctl" }, "BIRDBOX_SOCKET_PATH"],
    ]) {
      const inventory = validateInventory({ nodes: [{ ...legacy, ...change }] });
      const saved = inventory.nodes[0];
      for (const [field, value] of Object.entries(change)) assert.equal(saved[field], value);
      const bundle = configBundleForNode(inventory, saved);
      assert.match(bundle.main, /router id 192\.0\.2\.1/);
      bundle.resources.push({ relativePath: "define_old.conf", content: "define TEST = 1;" });
      for (const deploymentId of ["", "saved-deployment"]) {
        await withNodeConnections(async () => {
          for (const operation of [stageAndValidate, applyStagedConfig, rollbackNode]) {
            const result = await operation(saved, bundle, { deploymentId });
            assert.equal(result.ok, false);
            assert.equal(result.code, operation === applyStagedConfig ? "APPLY_NOT_STARTED" : "LEGACY_INSTANCE_MISMATCH");
            assert.equal(result.rollbackPrepared, undefined);
            assert.ok(result.stderr.includes(setting));
          }
        }, async (program, args) => {
          calls.push([program, args]);
          return { stdout: "", stderr: "" };
        });
        assert.equal(calls.length, 0, "no resource, config or journal operation may touch the new location");
        for (const action of ["apply", "rollback"]) {
          const script = birdFileTransaction(saved, bundle, action, deploymentId);
          const parsed = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
          assert.equal(parsed.status, 0, parsed.stderr);
          assert.ok(script.includes(setting));
          assert.doesNotMatch(script, /\bbirdc? -[cs] |\.rollback|\.candidate|\b(?:flock|mkdir|mv|rm|cp)\b/);
        }
      }
    }
  });
}

function mockNodeCommands(context, respond = () => ({})) {
  const calls = [];
  const mock = context.mock.method(childProcess, "execFile", (executable, args, options, callback) => {
    const call = { executable, args, command: args.at(-1), options, input: "" };
    calls.push(call);
    const stdin = new PassThrough();
    stdin.on("data", chunk => { call.input += chunk; });
    queueMicrotask(async () => {
      call.stdinEnded = stdin.writableEnded;
      const { error = null, stdout = "", stderr = "" } = await respond(call);
      callback(error, stdout, stderr);
    });
    return { stdin };
  });
  syncBuiltinESMExports();
  context.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

test("node processes receive EOF even without a payload and preserve diagnostics on failure", async context => {
  const calls = mockNodeCommands(context, call => call.executable === "ssh"
    ? { error: Object.assign(new Error("failed"), { code: 15 }), stdout: "partial", stderr: "unavailable" }
    : { stdout: "ready" });
  const options = { encoding: "utf8" };
  assert.deepEqual(await nodeProcess.run("bash", [], options), { stdout: "ready", stderr: "" });
  await assert.rejects(nodeProcess.run("ssh", [], options, "candidate\n"), {
    code: 15, stdout: "partial", stderr: "unavailable",
  });
  assert.deepEqual(calls.map(call => [call.input, call.stdinEnded]), [["", true], ["candidate\n", true]]);
});

for (const deploymentMode of ["include", "legacy"]) {
  test(`generates isolated ${deploymentMode} preflight and verifies every backup before switching paths`, async context => {
    const calls = mockNodeCommands(context);
    configureManagedSsh({ identityFile: "/tmp/unused-identity", knownHostsFile: "/tmp/unused-known-hosts" });
    const include = deploymentMode === "include";
    const directory = include ? "/var/lib/birdbox" : RUNTIME.baseDir;
    const managedNode = normalizeNode({
      id: "regular_generated", name: "Regular generated config",
      transport: include ? "ssh" : "local", sshHost: "router.example", sshUser: "birdbox",
      sshIdentity: include ? "managed" : "default", deploymentMode, routerId: "192.0.2.1",
    });
    const bundle = {
      main: `include "${directory}/resources/define_new.conf";\n# test-only main\n`,
      resources: [{ relativePath: "define_new.conf", content: "define TEST_ONLY_CONTENT = 1;\n" }],
      removedResources: ["define_old.conf"],
    };
    const options = { deploymentId: "transaction-1", signal: new AbortController().signal };
    const staged = await stageAndValidate(managedNode, bundle, options);
    assert.equal(staged.ok, true);
    assert.equal(staged.rollbackPrepared, true);
    assert.ok(calls.every(({ options: child }) => child.signal === options.signal));
    const stage = calls.at(-1);
    assert.equal(stage.input, bundle.main);
    assert.equal(calls.at(-2).input, bundle.resources[0].content);
    if (!include) {
      for (const transfer of calls.slice(-2)) {
        const create = transfer.command.indexOf("if [ ! -d '" + directory + "' ]; then");
        assert.ok(create > 0 && create < transfer.command.indexOf("install -d -o bird"));
        assert.ok(!transfer.command.includes("chmod 0750 '" + directory + "'"));
      }
    }
    assert.match(stage.command, /check_dir=\$\(mktemp -d/);
    assert.match(stage.command, /bird -p -c/);
    assert.match(stage.command, /awk -v targets=.*define_new\.conf/);
    if (include) assert.match(stage.command, /awk -v target=.*-v replacement=/);
    for (const call of calls) {
      const split = call.command.indexOf(`if awk -v target='${RUNTIME.configPath}.agent.conf'`);
      if (include) assert.equal(split, -1);
      else if (call.command.includes('cat > "$tmp"')) {
        assert.ok(split > call.command.indexOf("flock -n 9"));
        assert.ok(split < call.command.indexOf('cat > "$tmp"'));
      }
      assert.doesNotMatch(call.command, /\beval\b|\.switch\b|sed "s\|/);
      if (call.command.includes("current_file=")) {
        assert.match(call.command, /rollback_file=/);
        assert.match(call.command, /recovery_file=/);
        assert.match(call.command, /cmp -s "\$tmp" "\$version"/);
        assert.match(call.command, /ln "\$tmp" "\$version"/);
        assert.doesNotMatch(call.command, /mv .*"\$version"/);
        const glob = call.command.split("\n").find(line => line.startsWith("for file in "));
        assert.ok(glob.includes("[0123456789abcdef]".repeat(16) + ".conf"));
        assert.doesNotMatch(glob, /\*/);
        assert.match(call.command, /\[ ! -L "\$file" \]/);
      }
    }

    const beforeApply = calls.length;
    assert.equal((await applyStagedConfig(managedNode, bundle, options)).ok, true);
    assert.equal(calls.length, beforeApply + 1);
    const apply = calls.at(-1).command;
    const switchStart = apply.indexOf("\nswitching=1\n");
    assert.ok(switchStart > 0);
    for (const script of [stage.command, calls[beforeApply - 2].command, apply]) {
      const state = script.indexOf(" -v 'configure status'");
      assert.ok(state > script.indexOf("flock -n 9") && state > 0);
      assert.ok(state < script.indexOf(script === apply ? 'do save_path "$active"' : 'cat > "$tmp"'));
      assert.ok(script.indexOf("Configuration unconfirmed") > state);
      assert.ok(script.indexOf("Daemon is up and running") > script.indexOf("Configuration unconfirmed"));
    }
    if (include) {
      assert.doesNotMatch(apply, /check_legacy_instance|\bbird -c |\bbirdc .* down/);
      const prerequisite = apply.indexOf("BIRD 主配置缺少活动 Include");
      assert.ok(prerequisite > apply.indexOf("trap finish 0"));
      assert.ok(prerequisite < apply.indexOf('do save_path "$active"'));
      assert.ok(apply.includes("BIRD 主配置缺少活动 protocol device"));
      assert.ok(apply.includes("target='" + managedNode.generatedConfigPath + "'"));
    } else {
      assert.doesNotMatch(apply, /BIRD 主配置缺少活动 Include/);
    }
    const prepare = apply.slice(0, switchStart);
    assert.match(prepare, /files='.*define_new\.conf .*define_old\.conf .*\.conf'/);
    assert.match(prepare, /check_candidate '.*define_new\.conf' 'versions\/define_new\.[a-f0-9]{16}\.conf'/);
    assert.match(prepare, /for active in \$files; do save_path "\$active" "\$active.rollback"/);
    assert.match(prepare, /test -f "\$1" && cp -p/);
    assert.match(prepare, /if \[ -L "\$1" \]/);
    assert.match(prepare, /: > "\$2.missing"/);
    assert.match(prepare, /trap finish 0/);
    assert.match(prepare, /restore_path "\$active" "\$active.rollback"/);
    assert.match(apply.slice(switchStart), /rm -f '.*define_old\.conf'/);
    const stamp = prepare.match(/'([a-f0-9]{64})' > "\$marker"/)?.[1];
    const marker = stage.command.match(/'(staged-[a-f0-9]{64})' > "\$marker"/)?.[1];
    assert.ok(marker);
    // Reading the old marker is allowed before validation. Publishing the
    // new marker must happen only after a successful parser invocation.
    assert.ok(stage.command.indexOf("'" + marker + "' > \"$marker\"") > stage.command.indexOf("bird -p -c"));
    assert.ok(prepare.indexOf('mv -f "$marker"') > prepare.indexOf('do save_path "$active"'));
    const digests = prepare.indexOf('backup_digests >> "$marker"');
    assert.ok(digests > prepare.indexOf('do save_path "$active"'));
    assert.ok(digests < prepare.indexOf('mv -f "$marker"'));
    assert.ok(prepare.includes('digest=$(sha256sum < "$backup_file")'));
    assert.ok(prepare.includes('link_value=$(readlink "$backup_file")'));
    assert.ok(stamp);
    assert.equal((await rollbackNode(managedNode, bundle, options)).ok, true);
    const rollback = calls.at(-1).command;
    assert.ok(rollback.includes(stamp));
    assert.ok(rollback.includes(marker));
    assert.ok(rollback.indexOf(marker) < rollback.indexOf('do check_backup'));
    assert.ok(rollback.indexOf("check_backup \"$active.rollback\"") < rollback.indexOf("\nswitching=1\n"));
    assert.ok(rollback.includes("v2-" + stamp));
    const rejectChanged = rollback.indexOf("回滚文件内容已变化");
    assert.ok(rejectChanged > rollback.indexOf("actual=$(backup_digests)"));
    assert.ok(rejectChanged < rollback.indexOf('do save_path "$active"'));
    assert.match(rollback, /restore_path "\$active" "\$active.recovery"/);
    await rollbackNode(managedNode, bundle, { deploymentId: "transaction-2" });
    assert.ok(!calls.at(-1).command.includes(stamp));
    for (const { command } of calls) {
      assert.doesNotMatch(command, /test-only main|TEST_ONLY_CONTENT|transaction-1/);
      if (command.includes("cat > \"$tmp\"") || command.includes("switching=1")) {
        const beforeWrite = command.indexOf(command.includes("switching=1") ? "switching=1" : 'cat > "$tmp"');
        const guard = command.slice(0, beforeWrite);
        assert.match(guard, /flock -n 9 \|\| lock_failed/);
        assert.match(guard, /mkdir "\$busy" \|\| lock_failed/);
        assert.match(guard, /rmdir "\$busy"/);
        assert.match(guard, /restored-[a-f0-9]{64}/);
        assert.match(guard, /untouched-[a-f0-9]{64}/);
        assert.doesNotMatch(command, /rm .*"\$lock"|rmdir "\$lock"/);
      }
      const parsed = spawnSync("/bin/sh", ["-n"], { input: command, encoding: "utf8" });
      assert.equal(parsed.status, 0, parsed.stderr);
    }
  });
}

test("a failed candidate check is distinguishable from a failed switch or lost reply", async context => {
  let stderr = "changed candidate\nBIRDBOX_APPLY_NOT_STARTED";
  mockNodeCommands(context, () => ({ error: Object.assign(new Error("failed"), { code: 1 }), stderr }));
  const failed = await applyStagedConfig(node, "test");
  assert.equal(failed.code, "APPLY_NOT_STARTED");
  assert.equal(failed.stderr, "changed candidate");
  stderr = "connection lost";
  const unknown = await applyStagedConfig(node, "test");
  assert.notEqual(unknown.code, "APPLY_NOT_STARTED");
});

test("replay keeps the first rollback files and binds the marker to the ordered snapshot and deployment", async context => {
  const bundle = {
    main: "main",
    resources: [
      { relativePath: "define_one.conf", content: "first" },
      { relativePath: "define_two.conf", content: "second" },
    ],
    removedResources: ["define_old.conf"],
  };
  const deploymentId = "same-attempt";
  const calls = mockNodeCommands(context, () => ({ stdout: "BIRDBOX_APPLY_NOT_STARTED\n" }));
  const generate = (input = bundle, id = deploymentId) => birdFileTransaction(node, input, "apply", id);
  const apply = generate();
  const header = apply.match(/v3-([0-9a-f]{64})-[0-9a-f]{64}/);
  assert.ok(header);
  assert.equal(generate(), apply);
  assert.match(apply, /verify_link_content=1/);
  assert.match(apply, /test -f "\$backup_file"[\s\S]*?printf 'content /);
  assert.match(apply, /actual=\$\(backup_digests\)[\s\S]*?reuse=1/);
  assert.match(apply, /if \[ "\$reuse" -eq 0 \]; then\nfor active in \$files; do save_path/);
  assert.ok(!generate(bundle, "different-attempt").includes(header[0]));
  for (const change of [
    { main: "new main" },
    { removedResources: [] },
    { resources: [...bundle.resources].reverse() },
    { resources: bundle.resources.map(item => ({ ...item, content: "changed" })) },
  ]) assert.ok(!generate({ ...bundle, ...change }).includes(header[0]));

  assert.equal((await stageAndValidate(node, bundle, { deploymentId })).ok, true);
  assert.ok(calls.at(-1).command.includes("'v3-" + header[1] + "-'*) exit 0"));
  const rollback = await rollbackNode(node, bundle, { deploymentId });
  assert.equal(rollback.ok, true);
  assert.equal(rollback.code, "APPLY_NOT_STARTED");
  assert.equal(rollback.stdout, "");
  assert.ok(calls.at(-1).command.includes(header[0]));
  assert.ok(!birdFileTransaction(node, bundle, "rollback", "other").includes(header[0]));
});

test("cancelling preflight prevents later file transfers and never starts an aborted RPC", async context => {
  const controller = new AbortController();
  const calls = mockNodeCommands(context, () => {
    controller.abort();
    return {};
  });
  const bundle = {
    main: "test",
    resources: ["first", "second"].map(name => ({ relativePath: `define_${name}.conf`, content: name })),
  };
  const options = { signal: controller.signal };
  await assert.rejects(stageAndValidate(node, bundle, options), { name: "AbortError" });
  assert.equal(calls.length, 1);
  await assert.rejects(stageAndValidate({ ...node, transport: "agent" }, bundle, options), { name: "AbortError" });
  assert.equal(calls.length, 1);
});

test("SSH onboarding stages external resources under the node lock and rejects a stale inspection", async t => {
  let revision = 5;
  let changeDuringStage = false;
  const locks = new Set();
  const current = validateInventory({ nodes: [], defines: [{
    id: "irr", name: "IRR_V4", label: "IRR", type: "cidr4", nodeIds: null, enabled: true,
    entries: ["203.0.113.0/24"], entrySource: {
      kind: "irr-as-set", asSet: "AS-LAB", server: "rr.example", databases: [],
      refreshIntervalSeconds: 900, prefixLimit: 100, allowMoreSpecific: false,
    },
  }] });
  const store = { read: async () => current, revisionOf: () => revision };
  const withDeploymentLock = () => assert.fail("a connectivity check must not acquire the global deployment lock");
  const deploymentService = new DeploymentService({ store, withDeploymentLock,
    withPreviewLock: async (nodeId, run) => {
      locks.add(nodeId);
      try { return await run(); } finally { locks.delete(nodeId); }
    },
  });
  const calls = mockNodeCommands(t, call => {
    if (call.command.includes("---BIRDBOX---")) {
      assert.equal(locks.size, 0);
      return { stdout: "BIRD version 2.17.5\n---BIRDBOX---\n" };
    }
    if (call.command.includes("bird -p")) {
      assert.deepEqual([...locks], [
        "edge", "ssh:edge.example:22:/var/lib/birdbox/generated.conf",
        "ssh:edge.example:22:/var/lib/birdbox/resources/define_irr.conf",
      ]);
      if (changeDuringStage) revision++;
    }
    return {};
  });
  configureManagedSsh({ identityFile: "/tmp/unused-identity", knownHostsFile: "/tmp/unused-known-hosts" });
  const service = new NodeOnboardingService({ store, deploymentService, withDeploymentLock });
  const body = { id: "edge", name: "New router", transport: "ssh", sshHost: "edge.example", sshUser: "birdbox", routerId: "192.0.2.2" };
  const { signal } = new AbortController();
  assert.equal((await service.test(body, signal)).status, 200);
  assert.ok(calls.every(call => call.options.signal === signal));
  assert.ok(calls.some(call => call.input.includes("IRR_V4") && call.input.includes("203.0.113.0/24")));
  assert.match(calls.at(-1).input, /include ".*\/resources\/define_irr.conf";/);
  changeDuringStage = true;
  await assert.rejects(service.test(body), { status: 409, code: "STATE_CONFLICT" });
  assert.equal(locks.size, 0);
});

test("new SSH probes and creation exclude a shared path across temporary IDs, other targets proceed", async t => {
  const { store, deploymentService, lock, coordinator } = await setupResourceApi(t, {
    inventory: validateInventory({ nodes: [] }),
  });
  const stageStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let staged = 0;
  mockNodeCommands(t, async ({ command }) => {
    if (command.includes("---BIRDBOX---")) return { stdout: "BIRD version 2.17.5\n---BIRDBOX---\n" };
    if (command.includes("bird -p") && ++staged === 1) {
      stageStarted.resolve();
      await release.promise;
    }
    return {};
  });
  configureManagedSsh({ identityFile: "/tmp/mock-identity", knownHostsFile: "/tmp/mock-known-hosts" });
  let ids = 0;
  const service = new NodeOnboardingService({
    store, deploymentService, withDeploymentLock: lock,
    makeId: () => "node_" + ++ids, addEvent: () => {}, getEvents: () => [],
  });
  const body = { name: "Test", transport: "ssh", sshHost: "edge.example", sshUser: "birdbox", routerId: "192.0.2.3" };
  const active = service.test(body);
  await stageStarted.promise;
  try {
    assert.equal(coordinator.locked, false);
    const busy = { code: "TASK_BUSY", status: 409 };
    await assert.rejects(service.create({ ...body, sshHost: "EDGE.example" }), busy);
    await assert.rejects(service.test({ ...body, id: "another_id", sshHost: "edge.example." }), busy);
    assert.equal(staged, 1);
    for (const change of [{ sshHost: "another.example" }, { sshPort: 2200 }, { generatedConfigPath: "/etc/bird/extra.conf" }]) {
      assert.equal((await service.test({ ...body, ...change })).status, 200);
    }
    assert.equal(staged, 4);
    assert.deepEqual((await store.read()).nodes, []);
    assert.equal((await deploymentService.readJournal()).active, null);
  } finally {
    release.resolve();
  }
  assert.equal((await active).status, 200);
  const created = await service.create(body);
  assert.equal(created.status, 201);
  assert.deepEqual(created.payload.deployment.nodeIds, [created.payload.node.id]);
  assert.equal(staged, 5);
});

test("only an SSH target change or explicit resync reapplies unchanged files, always over the confirmed connection", async t => {
  const edge = normalizeNode({
    id: "edge", name: "Remote", transport: "ssh", sshIdentity: "managed", sshHost: "edge.example",
    sshUser: "birdbox", routerId: "192.0.2.2", deploymentMode: "include",
  });
  const h = await setupResourceApi(t, { inventory: validateInventory({ nodes: [edge] }) });
  configureManagedSsh({ identityFile: "/tmp/mock-identity", knownHostsFile: "/tmp/mock-known-hosts" });
  const calls = mockNodeCommands(t, ({ command }) => command.includes("---BIRDBOX---")
    ? { stdout: "BIRD version 2.17.5\n---BIRDBOX---\n" }
    : {});
  const renamed = await h.service.updateNode("edge", { name: "Updated name" });
  assert.deepEqual(renamed.payload.deployment.nodeIds, []);
  assert.deepEqual(calls, []);
  const moved = await h.service.updateNode("edge", { sshPort: 2200, sshHost: "replacement.example" });
  assert.deepEqual(moved.payload.deployment.nodeIds, [edge.id]);
  assert.ok(calls.length >= 3);
  for (const { executable, args } of calls) {
    assert.equal(executable, "ssh");
    assert.equal(args[args.indexOf("-p") + 1], "2200");
    assert.ok(args.includes("birdbox@replacement.example"));
    assert.ok(args.includes("ControlMaster=auto"));
    assert.ok(args.includes("UserKnownHostsFile=/tmp/mock-known-hosts"));
  }
  const validation = calls.find(call => call.command.includes("bird -p -c"));
  assert.match(validation.input, /included by the system BIRD configuration/);
  assert.doesNotMatch(validation.command, /mv -f [^\n]*generated\.conf['"]?\s*$/m);
  assert.ok(calls.some(call => call.command.includes("switching=1")));
  calls.length = 0;
  const resync = await h.service.updateNode("edge", { resync: true });
  assert.deepEqual(resync.payload.deployment.nodeIds, [edge.id]);
  assert.ok(calls.some(call => call.command.includes("switching=1")));
});

test("equivalent SSH hosts cannot share an active configuration across saved node IDs", async t => {
  const first = normalizeNode({
    id: "edge", name: "Edge", transport: "ssh", sshHost: "edge.example.", sshUser: "birdbox",
    deploymentMode: "include", routerId: "192.0.2.1",
  });
  const second = normalizeNode({ ...first, id: "ipv6", sshHost: "2001:db8::1", routerId: "192.0.2.2" });
  const h = await setupResourceApi(t, { inventory: validateInventory({ nodes: [first, second] }) });
  const calls = mockNodeCommands(t, () => ({ stdout: "BIRD version 2.17.5\n---BIRDBOX---\n" }));
  configureManagedSsh({ identityFile: "/tmp/mock-identity", knownHostsFile: "/tmp/mock-known-hosts" });
  const service = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock,
    makeId: () => "new_node", controllerPublicKey: () => "fixture", addEvent: () => {}, getEvents: () => [],
  });
  const conflict = { status: 409, code: "SSH_TARGET_CONFLICT" };
  for (const sshHost of ["EDGE.EXAMPLE", "2001:0db8:0:0:0:0:0:1"]) {
    const body = { name: "New", transport: "ssh", sshHost, sshUser: "other", routerId: "192.0.2.3" };
    await assert.rejects(service.test(body), conflict);
    await assert.rejects(service.create(body), conflict);
    await assert.rejects(service.createSetupScript(body), conflict);
  }
  await assert.rejects(h.service.updateNode("ipv6", { sshHost: "EDGE.EXAMPLE" }), conflict);
  assert.deepEqual(calls, []);
  assert.equal((await h.store.read()).nodes.length, 2);
  assert.equal((await h.deploymentService.readJournal()).active, null);
});

test("legacy aliased targets stay readable and repairable, without staging or clearing the shared file", async t => {
  const first = normalizeNode({ id: "a", name: "A", transport: "ssh", sshHost: "bird@old.example", routerId: "192.0.2.1" });
  const second = normalizeNode({
    ...first, id: "b", name: "B", sshHost: "old.example.", generatedConfigPath: "/etc/bird/ignored.conf", routerId: "192.0.2.2",
  });
  const h = await setupResourceApi(t, { inventory: validateInventory({ nodes: [first, second] }) });
  const calls = mockNodeCommands(t);
  const state = await h.store.read();
  assert.equal(state.nodes.length, 2);
  const conflict = { status: 409, code: "SSH_TARGET_CONFLICT" };
  await assert.rejects(h.service.updateNode("a", { resync: true }), conflict);
  const service = new NodeOnboardingService({
    store: h.store, deploymentService: h.deploymentService, withDeploymentLock: h.lock,
    makeId: () => "unused", addEvent: () => {}, getEvents: () => [],
  });
  await assert.rejects(service.decommission("b"), conflict);
  const result = await service.decommission("b", true);
  assert.deepEqual(result.state.nodes.map(node => node.id), ["a"]);
  assert.deepEqual(calls, []);
});

test("include deployments preserve operator files even when old inventories alias managed paths", async t => {
  const calls = mockNodeCommands(t);
  const saved = normalizeNode({
    id: "edge", name: "Edge", transport: "ssh", deploymentMode: "include", sshHost: "edge.example", sshUser: "birdbox",
    generatedConfigPath: "/etc/bird/generated.conf", routerId: "192.0.2.1",
  });
  for (const file of [
    "generated.conf.candidate", "generated.conf.rollback", "generated.conf.rollback.id", "generated.conf.rollback.json",
    "generated.conf.birdbox.lock", "generated.conf.birdbox.busy", "generated.conf.birdbox.lock/file", "generated.conf.rollback.closed",
    "generated.conf.recovery.missing", "generated.conf.switch", "versions/generated.conf.0123456789abcdef.conf",
    "resources/define_local.conf", "resources/define_local.conf.candidate", "resources/define_local.conf.rollback",
    "resources/versions/define_local.0123456789abcdef.conf.tmp",
  ]) {
    for (const field of ["mainConfigPath", "socketPath"]) {
      const node = normalizeNode({ ...saved, [field]: "/etc/bird/" + file });
      for (const operation of [stageAndValidate, applyStagedConfig, rollbackNode]) {
        await assert.rejects(operation(node, "reviewed"), { status: 400, message: /不能占用/ });
      }
    }
  }
  assert.equal(calls.length, 0);
  for (const file of ["generated.conf.example", "resources/define_local.conf.manual", "versions/other.conf.0123456789abcdef.conf"]) {
    const node = normalizeNode({ ...saved, mainConfigPath: "/etc/bird/" + file });
    assert.equal((await stageAndValidate(node, "reviewed")).ok, true);
  }
});

test("shared SSH directories allow independent includes but protect other nodes' live and rollback paths", async t => {
  const a = normalizeNode({
    id: "east", name: "East", transport: "ssh", sshHost: "edge.example.", sshUser: "birdbox",
    deploymentMode: "include", routerId: "192.0.2.1", generatedConfigPath: "/var/lib/birdbox/east.conf",
  });
  const b = normalizeNode({
    ...a, id: "west", name: "West", sshHost: "EDGE.EXAMPLE", routerId: "192.0.2.2",
    generatedConfigPath: "/var/lib/birdbox/west.conf",
  });
  const shared = {
    id: "prefixes", name: "PREFIXES", label: "IRR", type: "cidr4", nodeIds: null, enabled: true,
    entries: ["203.0.113.0/24"], entrySource: {
      kind: "irr-as-set", asSet: "AS-LAB", server: "rr.example", databases: [],
      refreshIntervalSeconds: 900, prefixLimit: 100, allowMoreSpecific: false,
    },
  };
  const current = validateInventory({ nodes: [a, b], defines: [{ ...shared, nodeIds: [a.id] }] });
  const owners = new SshTargets(current);
  owners.check(a);
  owners.check(b);
  const conflict = { status: 409, code: "SSH_TARGET_CONFLICT" };
  for (const target of [
    { ...b, generatedConfigPath: a.generatedConfigPath + ".rollback" },
    { ...b, mainConfigPath: a.generatedConfigPath + ".candidate" },
    { ...b, socketPath: a.generatedConfigPath },
    { ...b, generatedConfigPath: a.mainConfigPath },
    { ...b, generatedConfigPath: "/var/lib/birdbox/resources/define_prefixes.conf" },
  ]) assert.throws(() => owners.check(target), conflict);

  const candidate = validateInventory({ nodes: [a, b], defines: [shared] });
  const h = await setupResourceApi(t, { inventory: current });
  const calls = mockNodeCommands(t);
  const lockKeys = (node, state) => sshFileLocks(node, configBundleForNode(state, node));
  const keys = lockKeys(a, current);
  assert.equal(lockKeys(b, current).some(key => keys.includes(key)), false);
  const overlap = lockKeys(b, candidate).filter(key => keys.includes(key));
  assert.deepEqual(overlap, ["ssh:edge.example:22:/var/lib/birdbox/resources/define_prefixes.conf"]);
  await assert.rejects(h.deploymentService.applyPrepared(current, candidate, [b.id]), conflict);
  const removed = validateInventory({ nodes: [a, b], defines: [] });
  await assert.rejects(h.deploymentService.applyPrepared(candidate, removed, [a.id, b.id]), conflict);
  assert.deepEqual(calls, []);
  assert.equal((await h.deploymentService.readJournal()).active, null);
  const separate = { ...b, generatedConfigPath: "/var/lib/west/west.conf" };
  new SshTargets(candidate).check(separate);
});

test("a timed-out SSH switch keeps its journal through lock contention and resumes only after exclusive rollback", async t => {
  const denied = t.mock.method(nodeProcess, "run", async () => assert.fail("escaped process adapter"));
  t.after(() => assert.equal(denied.mock.callCount(), 0));
  const edge = normalizeNode({
    id: "edge", transport: "ssh", deploymentMode: "include", sshHost: "edge.example", sshUser: "birdbox",
    name: "Router", routerId: "192.0.2.1", mainConfigPath: RUNTIME.baseDir + "/main.conf",
    generatedConfigPath: RUNTIME.baseDir + "/generated.conf", socketPath: RUNTIME.socketPath,
  });
  const h = await setupResourceApi(t, { inventory: validateInventory({ nodes: [edge] }) });
  let busy = true;
  const commands = [];
  const adapter = async (executable, args) => {
    assert.equal(executable, "ssh");
    const command = args.at(-1);
    commands.push(command);
    if (command.includes('copy_path "$main.candidate" "$main"')) {
      throw Object.assign(new Error("lost remote reply"), { stderr: "timeout", code: "ETIMEDOUT" });
    }
    if (busy && command.includes('do restore_path "$active" "$active.rollback"')) {
      throw Object.assign(new Error("busy"), { stderr: "BIRD_TRANSACTION_BUSY：配置事务锁不可用", code: 1 });
    }
    return { stdout: "", stderr: "" };
  };
  await withNodeConnections(async () => {
    configureManagedSsh({ identityFile: RUNTIME.baseDir + "/mock-id", knownHostsFile: RUNTIME.baseDir + "/mock-hosts" });
    await assert.rejects(h.deploymentService.mutateAndApply(draft => { draft.nodes[0].name = "After"; }, [edge.id]), error => {
      assert.equal(error.deployment.rollback.succeeded, false);
      assert.equal(error.deployment.nodeResults[0].code, "BIRD_TRANSACTION_BUSY");
      return /timeout/.test(error.message);
    });
    const journal = (await h.deploymentService.readJournal()).active;
    assert.equal(journal.direction, "rollback");
    assert.deepEqual(journal.rollbackPreparedNodeIds, [edge.id]);
    await assert.rejects(h.deploymentService.recover(), /BIRD_TRANSACTION_BUSY/);
    assert.equal((await h.deploymentService.readJournal()).active.id, journal.id);
    busy = false;
    await h.deploymentService.recover();
    assert.equal((await h.deploymentService.readJournal()).active, null);
    assert.equal((await h.store.read()).nodes[0].name, "Router");
    assert.equal(commands.filter(command => command.includes("bird -p -c")).length, 1);
    const retry = commands.at(-1);
    assert.ok(retry.indexOf("flock -n 9") < retry.indexOf('saved=$(cat "$main.rollback.id")'));
    assert.ok(retry.indexOf('mv -f "$terminal" "$closed"') < retry.indexOf("echo 'BIRDBOX_APPLY_NOT_STARTED'", retry.indexOf("staged-")));
    assert.match(retry, /reload_bird\nswitching=0\n[\s\S]*'restored-[0-9a-f]{64}' >> "\$terminal"[\s\S]*completed=1/);
  }, adapter);
});

test("offline repair requires a stopped service and verifies the installed files without reload on SSH", async t => {
  const calls = mockNodeCommands(t);
  configureManagedSsh({ identityFile: "/tmp/unused-identity", knownHostsFile: "/tmp/unused-known-hosts" });
  const instance = normalizeNode({
    ...node, transport: "ssh", sshHost: "router.example", sshUser: "birdbox", sshIdentity: "managed", deploymentMode: "include",
    mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/managed.conf", socketPath: "/run/bird/bird.ctl",
  });
  const bundle = { main: "include \"/var/lib/birdbox/resources/define_A.conf\";\n", resources: [
    { relativePath: "define_A.conf", content: "define A = 1;\n" },
  ] };
  const options = { deploymentId: "repair", offlineRepair: true };
  assert.ok((await stageAndValidate(instance, bundle, options)).rollbackPrepared);
  assert.ok((await applyStagedConfig(instance, bundle, options)).ok);
  assert.ok((await rollbackNode(instance, bundle, options)).ok);
  assert.equal(calls.length, 5);
  for (const {command} of calls.slice(1)) {
    const parsed = spawnSync("/bin/sh", ["-n"], { input: command, encoding: "utf8" });
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.match(command, /ActiveState/);
    assert.match(command, /MainPID/);
    assert.doesNotMatch(command, /\bbirdc\b|\bsystemctl .*(?: (?:restart|start|stop) )|ip rule/);
    assert.match(command, /离线修复需要先确认/);
  }
  const install = calls.at(-2).command;
  assert.match(install, /bird -p -c '\/etc\/bird\/bird.conf'/);
  assert.ok(install.lastIndexOf("ActiveState") < install.indexOf('do save_path "$active"'));
  assert.doesNotMatch(calls.at(-1).command, /bird -p -c/);
  await assert.rejects(stageAndValidate({ ...node, deploymentMode: "legacy" }, bundle, options), /离线修复/);
  await assert.rejects(applyStagedConfig(instance, bundle, { offlineRepair: true }), /部署 ID/);
  await assert.rejects(rollbackNode(instance, bundle, { offlineRepair: true }), /部署 ID/);
  await assert.rejects(applyStagedConfig(instance, { ...bundle, removedResources: ["define_A2.conf"] }, options));
  assert.equal(calls.length, 5);
});
