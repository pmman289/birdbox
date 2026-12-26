import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { agentIdAssignment, agentOwnershipGuard } from "../src/agent-setup-script-identity.js";
import { prepareAgentSetup } from "../src/agent-setup-script.js";
import { normalizeNode } from "../src/bird-normalize-common.js";
import { shellSingleQuote } from "../src/setup-script-common.js";

function installer(id, migration) {
  const node = normalizeNode({
    id, name: "Router", routerId: "192.0.2.1", transport: "agent",
    mainConfigPath: `/etc/bird/${id}.conf`, generatedConfigPath: `/etc/birdbox/${id}.conf`,
    socketPath: `/run/bird/${id}.ctl`,
  });
  return prepareAgentSetup(node, "https://controller.example", [], migration)("test_only_placeholder").script;
}

function checkSyntax(script) {
  const parsed = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
}

test("installer matches only literal historical assignments of the requested node ID", () => {
  const id = "router_01";
  const pattern = agentIdAssignment(id);
  // The generated ERE uses the common subset of POSIX and RegExp syntax.
  const line = new RegExp(pattern);
  for (const value of [
    "BIRDBOX_NODE_ID=router_01", "BIRDBOX_NODE_ID='router_01'",
    'BIRDBOX_NODE_ID="router_01"', "  export\tBIRDBOX_NODE_ID='router_01'\r",
    " BIRDBOX_NODE_ID = router_01\t",
  ]) assert.ok(line.test(value), value);
  for (const value of [
    "", "# BIRDBOX_NODE_ID=router_01", "OTHER_BIRDBOX_NODE_ID=router_01",
    "BIRDBOX_NODE_ID=router_010", "BIRDBOX_NODE_ID=router_02", "BIRDBOX_NODE_ID=ROUTER_01",
    "BIRDBOX_NODE_ID='router_01", "BIRDBOX_NODE_ID=$NODE", "BIRDBOX_NODE_ID=$(other)",
    'BIRDBOX_NODE_ID="router_01"; other', "BIRDBOX_NODE_ID=router_01 BIRDBOX_NODE_ID=other",
  ]) assert.equal(line.test(value), false, value);
  assert.throws(() => agentIdAssignment("router.*"), { status: 400 });
  const guard = agentOwnershipGuard(id);
  assert.ok(guard.includes("awk -v wanted=" + shellSingleQuote(pattern)));
  assert.match(guard, /\$0 ~ wanted \{ seen\+\+; next \}/);
  assert.match(guard, /END \{ if \(bad \|\| seen != 1\) exit 1 \}/);
  assert.match(guard, /index\(\$0, "BIRDBOX_NODE_ID"\)/);
  assert.match(guard, /2>\/dev\/null < "\$1"/);
  assert.doesNotMatch(guard, /\b(?:eval|source|print|printf|cat|BIRDBOX_AGENT_TOKEN)\b|^\s*\.\s/m);
  checkSyntax(guard);
});

test("both possible env files must establish ownership before an existing host-wide service can be replaced", () => {
  const guard = agentOwnershipGuard("first");
  assert.match(guard, /test ! -L \/etc\/birdbox \|\| return 1/);
  assert.match(guard, /owner_found=0\s+for current_env in \/etc\/birdbox\/agent\.env \/etc\/birdbox-agent\.env; do/);
  const probe = guard.slice(guard.indexOf("for current_env"), guard.indexOf("for installed"));
  assert.ok(probe.indexOf('test ! -L "$current_env" || return 1') >= 0);
  assert.ok(probe.indexOf('test ! -L "$current_env"') < probe.indexOf('[ ! -e "$current_env" ]'));
  assert.match(probe, /test -f "\$current_env" && test -r "\$current_env" \|\| return 1/);
  assert.match(probe, /trusted_agent_path "\$current_env" && owns_agent_env "\$current_env" \|\| return 1\s+owner_found=1/);
  assert.doesNotMatch(probe, /break|return 0/);
  assert.match(guard, /for installed in .*birdbox-agent\.service .*init\.d\/birdbox-agent .*bin\/birdbox-agent;/);
  assert.match(guard, /if \[ -e "\$installed" \]; then\s+test -f "\$installed" && test "\$owner_found" -eq 1 \|\| return 1/);
  assert.match(guard, /先完成原节点退役/);
});

test("different BIRD configs contend on one host lock and check ownership before download, include and service changes", () => {
  for (const [id, migration] of [["first", false], ["second", true]]) {
    const script = installer(id, migration);
    checkSyntax(script);
    assert.ok(script.includes(`MAIN_CONFIG='/etc/bird/${id}.conf'`));
    assert.ok(script.includes(agentOwnershipGuard(id)));
    assert.ok(script.includes(`BIRDBOX_NODE_ID='${id}'`));
    assert.match(script, /AGENT_INSTALL_LOCK=\/var\/run\/birdbox-agent\.install\.lock\nAGENT_LOCK_HELD=0/);
    assert.match(script, /if \[ "\$AGENT_LOCK_HELD" -eq 1 \]; then\s+rmdir "\$AGENT_INSTALL_LOCK"/);
    assert.match(script, /mkdir "\$AGENT_INSTALL_LOCK" \|\| \{[^}]*exit 1\s+\}\s+AGENT_LOCK_HELD=1/);
    const steps = [
      "trap 'cleanup' 0", 'mkdir "$AGENT_INSTALL_LOCK"', "AGENT_LOCK_HELD=1",
      "\nrequire_agent_owner\n", 'download "$AGENT_URL" "$TMP"', "\nrequire_agent_owner\n",
      "BIRD_SOCKET_GID=", 'ENV_TMP=$(mktemp "$ENV_FILE.XXXXXX")', "\nrequire_agent_owner\n",
      migration ? "apply_bird_include existing" : "apply_bird_include", "\nrequire_agent_owner\n",
      "REPLACING=1", 'mv -f "$ENV_TMP" "$ENV_FILE"', "systemctl restart birdbox-agent",
    ];
    let previous = -1;
    for (const step of steps) {
      const at = script.indexOf(step, previous + 1);
      assert.ok(at > previous, step);
      previous = at;
    }
    assert.equal(script.match(/test_only_placeholder/g)?.length, 1);
  }
});
