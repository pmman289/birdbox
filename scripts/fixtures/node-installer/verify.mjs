import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";

const directory = "/verification";
const node = {
  id: "node_installer_e2e", name: "Installer E2E", transport: "agent",
  routerId: "192.0.2.1", mainConfigPath: "/etc/bird/bird.conf",
  generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl",
};
let cookie = await fs.readFile(`${directory}/cookie`, "utf8").catch(() => "");

async function api(path, method = "GET", body) {
  const response = await fetch(`http://127.0.0.1:3000${path}`, {
    method, headers: body === undefined ? { cookie } : { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const value = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${value.error ?? "request failed"}`);
  return value;
}

async function writeInstaller(name, result) {
  assert.equal(result.nodeId, node.id);
  assert.ok(result.setupScriptUrl && result.agentToken);
  await fs.writeFile(`${directory}/${name}.json`, JSON.stringify({ agentToken: result.agentToken }), { mode: 0o600 });
  await fs.writeFile(`${directory}/${name}.sh`, result.script, { mode: 0o600 });
  // routing-lab mounts the checkout and its dependencies at /app. This
  // verifier itself is copied into /verification and runs under plain Node.
  const { tsImport } = createRequire("/app/package.json")("tsx/esm/api");
  const { setupCommand } = await tsImport("/app/packages/contracts/src/setup-command.ts", import.meta.url);
  const command = setupCommand(result.setupScriptUrl) + "\n";
  await fs.writeFile(`${directory}/${name}-command.sh`, command, { mode: 0o600 });
}

async function testNode() {
  const preview = await api("/api/nodes/test", "POST", node);
  assert.equal(preview.ok, true);
  assert.equal(preview.runtime.bird2, true);
  return preview;
}

function assertDeployed(result) {
  assert.equal(result.deployment.applied, true);
  assert.deepEqual(result.deployment.nodeIds, [node.id]);
  assert.equal(result.deployment.nodeResults.find(item => item.nodeId === node.id)?.status, "success");
}

switch (process.argv[2]) {
  case "setup": {
    const password = `Installer-${randomUUID()}`;
    const response = await fetch("http://127.0.0.1:3000/api/auth/setup", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ password, confirmation: password }),
    });
    assert.equal(response.status, 201);
    cookie = response.headers.get("set-cookie").split(";")[0];
    await fs.writeFile(`${directory}/cookie`, cookie, { mode: 0o600 });
    await writeInstaller("first", await api("/api/nodes/setup-script", "POST", node));
    console.log("PASS: authenticated onboarding installer retrieval");
    break;
  }
  case "create": {
    const { onboardingPreviewId } = await testNode();
    assert.ok(onboardingPreviewId, "creation requires a successful preview bound to the registered Agent");
    const result = await api("/api/nodes", "POST", { ...node, onboardingPreviewId });
    assert.equal(result.node.id, node.id);
    // There are no inherited resources yet. The sentinel must deploy to the new node.
    assert.deepEqual(result.deployment.nodeIds, []);
    await testNode();
    const resource = await api("/api/statics", "POST", {
      nodeId: node.id, label: "Migration sentinel", name: "installer_sentinel", family: "ipv4",
      inventoryRevision: result.inventoryRevision,
      raw: "route 198.51.100.0/24 blackhole;", import: "all", export: "none", enabled: true,
    });
    assertDeployed(resource);
    await fs.writeFile(`${directory}/inventory.json`, JSON.stringify(resource.inventory), { mode: 0o600 });
    console.log("PASS: Agent registration, connection check and real BIRD resource deployment");
    break;
  }
  case "reinstall": {
    const before = (await api("/api/dashboard")).inventory;
    assert.equal(before.nodes.length, 1);
    await writeInstaller("reinstall", await api(`/api/nodes/${node.id}/reinstall-script`, "POST"));
    assert.deepEqual((await api("/api/dashboard")).inventory, before);
    console.log("PASS: reinstall retrieval preserves inventory and original node identity");
    break;
  }
  case "credentials": {
    // Compatibility heartbeats accept either token. Only the current
    // registration can receive work, including the real preflight below.
    const owner = process.argv[3];
    assert.ok(owner === "first" || owner === "reinstall");
    const inactive = owner === "first" ? "reinstall" : "first";
    const { agentToken } = JSON.parse(await fs.readFile(`${directory}/${inactive}.json`, "utf8"));
    const poll = await fetch("http://127.0.0.1:3000/api/agent/tasks/poll", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ nodeId: node.id, deliveryAck: true }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(poll.status, 409, "the inactive installer must not receive tasks");
    assert.equal((await poll.json()).code, "AGENT_REGISTRATION_REPLACED");
    await testNode();
    console.log(`PASS: only the ${owner} Agent owns task delivery`);
    break;
  }
  case "online": {
    const expectedHostname = process.argv[3];
    assert.ok(expectedHostname);
    const registration = `${directory}/registration`;
    const previous = await fs.readFile(registration, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    let current;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = (await api("/api/agent/status")).agents.find((item) => item.nodeId === node.id);
      // A reinstall on the same host changes the owning registration. A
      // clean host using that same credential changes the reported hostname.
      if (status?.connected && status.hostname === expectedHostname && status.registeredAt) {
        const observed = JSON.stringify([status.hostname, status.registeredAt]);
        if (observed !== previous) { current = observed; break; }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(current, "a fresh registration must arrive from the expected host");
    await testNode();
    await fs.writeFile(registration, current, { mode: 0o600 });
    console.log("PASS: actual Agent on expected host is connected");
    break;
  }
  case "apply": {
    const saved = JSON.parse(await fs.readFile(`${directory}/inventory.json`, "utf8"));
    const { inventory, inventoryRevision } = await api("/api/dashboard");
    assert.deepEqual(inventory, saved);
    assert.ok(Number.isSafeInteger(inventoryRevision) && inventoryRevision > 0);
    const result = await api(`/api/nodes/${node.id}`, "PUT", { ...node, resync: true, inventoryRevision });
    assert.equal(result.node.id, node.id);
    assertDeployed(result);
    assert.deepEqual(result.inventory.staticProtocols, saved.staticProtocols);
    console.log("PASS: saved resources survive reinstall and pass real preflight/deployment");
    break;
  }
  default: throw new Error("Unknown verification action");
}
