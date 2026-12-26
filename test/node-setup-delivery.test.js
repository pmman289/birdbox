import assert from "node:assert/strict";
import test from "node:test";
import { AgentBroker } from "../src/agent-broker.js";
import { validateInventory } from "../src/bird.js";
import { MemoryDatabase } from "../src/database.js";
import { NodeOnboardingService } from "../src/node-onboarding-service.js";
import { sshFileLocks, SshTargets } from "../src/ssh-targets.js";

const input = { id: "edge", name: "Edge", routerId: "192.0.2.2", transport: "agent" };
const sshNode = { ...input, transport: "ssh", sshUser: "birdbox", sshHost: "192.0.2.2", deploymentMode: "include" };
const controllerKey = "ssh-ed25519 synthetic-key birdbox";
const ticket = result => new URL(result.payload.setupScriptUrl).pathname.split("/").at(-1);

async function fixture(node, overrides = {}) {
  const broker = new AgentBroker({ database: new MemoryDatabase() });
  await broker.initialize();
  const inventory = validateInventory({ nodes: [node] });
  const service = new NodeOnboardingService({
    store: { read: async () => inventory, revisionOf: state => state === inventory ? 1 : null }, withDeploymentLock: async operation => operation(),
    deploymentService: { runWithNodeLocks: async (_ids, operation) => operation() },
    controllerPublicKey: () => controllerKey,
    agentControllerUrl: "https://controller.example/prefix///", agentBroker: broker,
    getEvents: () => [], addEvent: () => {}, ...overrides,
  });
  return { broker, inventory, service };
}

test("an installer admits exactly three downloads even when many callers arrive together", async () => {
  const { service } = await fixture(input);
  const setup = await service.createReinstallScript(input.id);
  assert.match(setup.payload.setupScriptUrl, /^https:\/\/controller\.example\/prefix\/api\/nodes\/setup-script\//);
  const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => service.getSetupScript(ticket(setup))));
  assert.equal(attempts.filter(item => item.status === "fulfilled" && item.value === setup.payload.script).length, 3);
  assert.equal(attempts.filter(item => item.status === "rejected" && item.reason.status === 404).length, 9);
});

test("invalid controller settings and local node IDs cannot rotate a working Agent credential", async () => {
  for (const [node, settings, status] of [
    [input, { agentControllerUrl: "https://invalid.example?bad" }, 500],
    [{ ...input, transport: "local" }, {}, 409],
  ]) {
    const { service, broker } = await fixture(node, settings);
    const token = await broker.issueToken(node.id);
    await assert.rejects(service.createSetupScript({ ...input, rotateCredential: true }), { status });
    assert.equal(broker.authenticate(input.id, token), true);
  }
});

test("Agent installer keeps rollback files until after service verification and never echoes credentials", async () => {
  const { service } = await fixture(input);
  const { script, agentToken } = (await service.createReinstallScript(input.id)).payload;
  assert.equal(script.split(agentToken).length - 1, 1);
  assert.ok(script.includes("BIRDBOX_AGENT_TOKEN='" + agentToken + "'"));
  assert.ok(script.includes('restore_file "$ENV_FILE" "$OLD_ENV" "$ENV_TMP"'));
  assert.ok(script.includes('restore_file "$SERVICE" "$OLD_SERVICE" "$SERVICE_TMP"'));
  assert.ok(script.includes('restore_file /usr/local/bin/birdbox-agent "$OLD_PROGRAM" "$TMP"'));
  assert.match(script, /--proto-redir '=https'/);
  assert.match(script, /WAS_RUNNING=1/);
  assert.match(script, /WAS_ENABLED=1/);
  assert.match(script, /恢复 BIRD 主配置失败/);
  const markers = [
    "trap 'cleanup' 0", 'download "$AGENT_URL"', 'OLD_ENV=$(backup_file "$ENV_FILE")',
    "\napply_bird_include\n", "\nREPLACING=1", 'mv -f "$ENV_TMP" "$ENV_FILE"',
    "\nCONTROLLING=1", "systemctl restart birdbox-agent", "\nCOMMITTED=1",
  ].map(item => script.indexOf(item));
  assert.ok(markers.every((offset, i) => offset >= 0 && (!i || offset > markers[i - 1])));
});

test("SSH installer uses one public key snapshot and stages only restricted keys before BIRD accepts the include", async t => {
  const controllerPublicKey = t.mock.fn(() => controllerKey);
  const { service } = await fixture(sshNode, { controllerPublicKey });
  const { script, publicKey } = (await service.createReinstallScript(sshNode.id)).payload;
  assert.equal(controllerPublicKey.mock.callCount(), 1);
  assert.equal(publicKey, controllerKey);
  assert.ok(script.includes("CONTROLLER_KEY='" + publicKey + "'"));
  assert.ok(script.includes('KEY_LINE="restrict $CONTROLLER_KEY"'));
  assert.match(script, /SSH 用户不能以 root 组作为主组/);
  assert.match(script, /test ! -L "\$CONFIG_DIR\/\$CURRENT_TARGET"/);
  assert.match(script, /INITIAL_FILE=\$\(mktemp/);
  assert.doesNotMatch(script, /> "\$HOME_DIR\/\.ssh\/authorized_keys"/);
  assert.match(script, /INIT_MODIFIED=1/);
  assert.match(script, /cp -p "\$INIT_BACKUP" "\$BIRD_INIT"/);
  const publish = script.indexOf('mv -f "$KEY_TEMP" "$HOME_DIR/.ssh/authorized_keys"');
  assert.ok(script.indexOf("\napply_bird_include\n") > script.indexOf("KEY_TEMP=$(mktemp"));
  assert.ok(publish > script.indexOf("\napply_bird_include\n"));
  assert.ok(script.indexOf("\nSSH_COMMITTED=1") > publish);
  const invalid = await fixture(sshNode, { controllerPublicKey: () => controllerKey + "\n" + controllerKey });
  await assert.rejects(invalid.service.createReinstallScript(sshNode.id), { code: "SSH_CONTROLLER_KEY_INVALID" });
});

for (const committed of [false, true]) {
  test(`an SSH installer follows the committed promotion even when cleanup fails (committed: ${committed})`, async () => {
    const { service } = await fixture(sshNode, {
      agentBroker: { currentRegistration: () => ({ isCurrent: () => true }) },
      deploymentService: {
        async applyPrepared() { throw Object.assign(new Error("cleanup failed"), { deployment: { applied: committed } }); },
      },
    });
    const setup = await service.createReinstallScript(sshNode.id);
    await assert.rejects(service.promoteToAgent(sshNode.id, { inventoryRevision: 2 }), { code: "STATE_CONFLICT" });
    assert.equal(await service.getSetupScript(ticket(setup)), setup.payload.script);
    await assert.rejects(service.promoteToAgent(sshNode.id, { inventoryRevision: 1 }), /cleanup failed/);
    if (committed) await assert.rejects(service.getSetupScript(ticket(setup)), { status: 404 });
    else assert.equal(await service.getSetupScript(ticket(setup)), setup.payload.script);
  });
}

test("SSH ownership and locks agree on mapped IPv4 addresses without resolving external hosts", () => {
  const inventory = validateInventory({ nodes: [sshNode] });
  const owner = inventory.nodes[0];
  const targets = new SshTargets(inventory);
  const bundle = { main: "", resources: [{ relativePath: "define_demo.conf", content: "" }] };
  for (const sshHost of ["::ffff:192.0.2.2", "0:0:0:0:0:ffff:c000:202"]) {
    const alias = { ...owner, id: "other", sshHost };
    assert.deepEqual(sshFileLocks(owner, bundle), sshFileLocks(alias, bundle));
    assert.throws(() => targets.check(alias), { code: "SSH_TARGET_CONFLICT" });
    targets.check({ ...alias, sshPort: 2222 });
  }
});
