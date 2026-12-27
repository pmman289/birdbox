import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setupResourceApi } from "./helpers/resource-api.js";
import { nativeBirdSkipReason, parseBirdConfig } from "./helpers/native-bird.js";
import { examples } from "../apps/web/src/operations/native-examples.ts";
import { validateInventory } from "../src/bird-inventory.ts";
import { normalizeBirdExtension, emptyBirdExtension } from "../src/bird-extension.ts";
import { configBundleForNode, configForNode } from "../src/inventory-domain.ts";
import { compareManagedFiles } from "../src/bird-file-report.ts";
import { withNodeConnections, configureManagedSsh } from "../src/node-executor.ts";
import { forgetNode, removeNode } from "../src/node-removal.ts";
import { readDeploymentJournal } from "../src/deployment-journal.ts";
import { InventoryStore } from "../src/store.ts";
import { birdCommand } from "../src/bird-operation-command.ts";
import { historyRetention } from "../packages/contracts/src/bird-history.ts";

const endpoint = "/api/nodes/one/bird/config";
const history = "/api/bird/history";
const example = {
  nodeId: "one",
  preamble: "ipv4 table lab4;\nfilter lab_import { if net ~ [192.0.2.0/24+] then accept; reject; }",
  epilogue: 'protocol rip lab_rip {\n  ipv4 { table lab4; import filter lab_import; export none; };\n  interface "bb-lab*";\n}',
  bfdBody: 'interface "bb-lab*" { min rx interval 250 ms; min tx interval 250 ms; multiplier 3; };',
};

const edit = (inventoryRevision = 1, extension = example) =>
  ({ action: "edit", nodeId: "one", inventoryRevision, extension });
const restore = (inventoryRevision, sourceRevision) => ({ action: "restore", inventoryRevision, sourceRevision });

async function reviewed(h, input, path = endpoint) {
  const response = await h.request("POST", path + "/preview", input);
  assert.equal(response.statusCode, 200, response.body);
  const { valid, previewId, candidateHash } = response.json();
  assert.equal(valid, true, response.body);
  return { ...input, previewId, candidateHash };
}

test("a native extension is scoped, included in the complete file and accepted by the BIRD 2 parser",
  { skip: nativeBirdSkipReason({ requireV2: true }) }, async t => {
  const h = await setupResourceApi(t);
  const state = await h.store.read();
  const withNative = validateInventory({ ...state, birdExtensions: [example] });
  const text = configForNode(withNative, state.nodes[0]);
  assert.equal(configForNode(withNative, state.nodes[1]), configForNode(state, state.nodes[1]));
  assert.ok(text.indexOf("lab4") < text.indexOf("lab_rip"));
  assert.equal(text.match(/protocol bfd birdbox_bfd/g).length, 1);
  const dir = await mkdtemp(join(tmpdir(), "birdbox-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "bird.conf");
  await writeFile(path, "router id 192.0.2.1;\nprotocol device {}\n" + text);
  await parseBirdConfig(path);
  assert.throws(() => removeNode(withNative, state.nodes[0]), /原生配置/);
  assert.equal(forgetNode(withNative, state.nodes[0]).birdExtensions, undefined);
});

test("native clauses cannot consume generated syntax or configure files, secrets or control sockets", () => {
  for (const preamble of [
    'include "/etc/example";', 'Include "/etc/example";', "'cli' \"control\";", 'log /*note*/ "file" all;',
    'protocol mrt file { filename "example"; }', 'mrtdump "example";', 'password "value";',
    'secret /*note*/ "value";', 'bird private key "sample";', 'passwords { "value"; }',
    'define BAD = "x\\\";\ninclude "example";', '/* unterminated', '"unterminated', '}', '{', 'x\x00', 'x'.repeat(65537),
  ]) assert.throws(() => normalizeBirdExtension({ ...example, preamble }), { status: 400 });
  assert.doesNotThrow(() => normalizeBirdExtension({ ...example, preamble: 'log syslog all;\n# include\n/* } */\ndefine regular_text = "include and }";' }));
  assert.throws(() => normalizeBirdExtension({ nodeId: "one", epilogue: "partial" }), { status: 400 });
  assert.throws(() => validateInventory({ nodes: [], birdExtensions: [example] }), /不存在/);
});

test("native preview binds complete node state and deploys once, history and other edits retain native clauses", async t => {
  const h = await setupResourceApi(t);
  const start = (await h.request("GET", endpoint)).json();
  assert.deepEqual(start.extension, emptyBirdExtension("one"));
  assert.equal((await h.request("POST", endpoint, edit())).statusCode, 409);
  assert.equal((await h.request("POST", endpoint + "/preview", edit(1, { ...example, nodeId: "two" }))).statusCode, 409);
  const input = await reviewed(h, edit());
  assert.deepEqual(h.calls.map(c => c.method), ["bird.stage"]);
  assert.match(h.calls[0].params.config, /protocol rip lab_rip/);
  const changed = { ...input, extension: { ...example, epilogue: "" } };
  assert.equal((await h.request("POST", endpoint, changed)).statusCode, 409);
  const committed = await h.request("POST", endpoint, input);
  assert.equal(committed.statusCode, 200, committed.body);
  assert.equal(committed.json().inventoryRevision, 2);
  assert.deepEqual(committed.json().deployment.nodeIds, ["one"]);
  assert.deepEqual(h.calls.map(c => c.method), ["bird.stage", "bird.stage", "bird.apply"]);
  assert.equal((await h.request("POST", endpoint, input)).statusCode, 409);
  const saved = (await h.request("GET", endpoint)).json();
  assert.deepEqual(saved.extension, example);
  assert.match(saved.config, /lab_rip/);
  const old = (await h.request("GET", endpoint + "?revision=1")).json();
  assert.equal(old.config, start.config);
  assert.equal(old.sourceRevision, 1);
  assert.equal(old.comparison.changed, true);
  assert.match(old.comparison.unified, /-protocol rip lab_rip/);
  assert.equal((await h.store.birdHistory.list())[0].revision, 1);
  h.calls.length = 0;
  const next = await h.request("POST", "/api/defines", {
    id: "sample", name: "LabDefine", label: "Additional", type: "expression", value: "1", nodeIds: ["one"], enabled: true,
  });
  assert.equal(next.statusCode, 201, next.body);
  assert.ok(h.calls.some(c => c.method === "bird.stage" && c.params.config.includes("lab_rip") && c.params.config.includes("LabDefine")));
  assert.deepEqual((await h.store.read()).birdExtensions, [example]);
  const cleared = await reviewed(h, edit(3, emptyBirdExtension("one")));
  assert.equal((await h.request("POST", endpoint, cleared)).statusCode, 200);
  assert.equal((await h.store.read()).birdExtensions, undefined);
  assert.equal((await h.database.readState("inventory")).value.birdExtensions, undefined);
});

test("failed validation and late apply failure do not save native clauses or evict a good version", async t => {
  const h = await setupResourceApi(t);
  h.failures.set("one:bird.stage", 'syntax error password "fixture-secret"');
  const failed = await h.request("POST", endpoint + "/preview", edit());
  assert.equal(failed.statusCode, 200, failed.body);
  assert.equal(failed.json().valid, false);
  assert.doesNotMatch(failed.body, /fixture-secret/);
  const { previewId, candidateHash } = failed.json();
  assert.equal((await h.request("POST", endpoint, { ...edit(), previewId, candidateHash })).statusCode, 409);
  h.failures.clear();
  const input = await reviewed(h, edit());
  h.failures.set("one:bird.apply", "test apply failed");
  const rejected = await h.request("POST", endpoint, input);
  assert.equal(rejected.statusCode, 502, rejected.body);
  assert.equal(rejected.json().deployment.rollback.succeeded, true);
  assert.equal((await h.store.read()).birdExtensions, undefined);
  assert.deepEqual(await h.store.birdHistory.list(), []);
  assert.ok(h.calls.some(c => c.method === "bird.rollback"));
});

test("resync requires successful validation even with unchanged inventory; file checks return no raw files", async t => {
  const h = await setupResourceApi(t);
  h.outputs.set("one:bird.compare", "different\nincluded");
  const path = "/api/nodes/one/bird/files";
  const res = await h.request("GET", path);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().matched, false);
  assert.equal(res.json().files[0].status, "different");
  assert.doesNotMatch(res.body, /sha256|[a-f0-9]{64}/);
  h.outputs.set("one:bird.compare", "match");
  assert.equal((await h.request("GET", path)).statusCode, 502);
  h.outputs.set("one:bird.compare", "match\ninvalid");
  assert.equal((await h.request("GET", path)).json().matched, false);
  h.outputs.set("one:bird.compare", "match\nincluded");
  assert.equal((await h.request("GET", path)).json().matched, true);
  h.calls.length = 0;
  const input = await reviewed(h, { action: "resync", nodeId: "one", inventoryRevision: 1 });
  const committed = await h.request("POST", endpoint, input);
  assert.equal(committed.statusCode, 200, committed.body);
  assert.deepEqual(h.calls.map(c => c.method), ["bird.stage", "bird.stage", "bird.apply"]);
  assert.deepEqual(await h.store.birdHistory.list(), []);
});

test("pinned backups, full reviewed restore and redo survive restart without changing management or drafts", async t => {
  const h = await setupResourceApi(t);
  const label = { inventoryRevision: 1, revision: 1, previous: null, label: "Before maintenance" };
  const kept = await h.request("POST", history + "/label", label);
  assert.equal(kept.statusCode, 200, kept.body);
  assert.equal(kept.json().inventoryRevision, 1);
  assert.equal(kept.json().entries[0].label, label.label);
  assert.equal((await h.request("POST", history + "/label", label)).statusCode, 409);
  const input = await reviewed(h, edit());
  await h.request("POST", endpoint, input);
  await h.store.saveOspfDraft({ id: "fixture", name: "not applied" }, 2);
  const current = await h.store.read();
  const next = structuredClone(current);
  next.nodes[0].name = "Renamed";
  next.birdExtensions.push({ ...example, nodeId: "two" });
  await h.store.replace(current, next);
  const restarted = new InventoryStore({ database: h.database, dataDir: "/unused", nodesPath: "/unused", legacySessionPath: "/unused" });
  await restarted.initialize();
  const entries = await restarted.birdHistory.list();
  assert.deepEqual(entries.map(e => e.revision), [2, 1]);
  assert.equal(entries[1].label, label.label);
  h.calls.length = 0;
  const path = history + "/restore";
  const review = await reviewed(h, restore(3, 1), path);
  assert.deepEqual(h.calls.map(c => c.nodeId).sort(), ["one", "two"]);
  assert.equal((await h.request("POST", path, { ...review, sourceRevision: 2 })).statusCode, 409);
  const committed = await h.request("POST", path, review);
  assert.equal(committed.statusCode, 200, committed.body);
  assert.deepEqual(committed.json().deployment.nodeIds, ["one", "two"]);
  assert.equal((await h.store.read()).nodes[0].name, "Renamed");
  assert.equal((await h.store.read()).birdExtensions, undefined);
  assert.equal((await h.store.readOspfDraft("fixture")).domain.name, "not applied");
  const back = await h.request("POST", path, await reviewed(h, restore(4, 3), path));
  assert.equal(back.statusCode, 200, back.body);
  assert.equal((await h.store.read()).birdExtensions.length, 2);
  assert.equal((await h.request("GET", history)).json().entries.length, 4);
});

test("history rotates within its bound, retains pinned versions, rejects changed endpoints and stale commits", async t => {
  const h = await setupResourceApi(t);
  const label = { inventoryRevision: 1, revision: 1, previous: null, label: "Base" };
  assert.equal((await h.request("POST", history + "/label", label)).statusCode, 200);
  for (let i = 1; i < historyRetention + 5; i++) {
    const value = await h.store.read();
    value.birdExtensions = [{ ...example, epilogue: "# revision " + (i + 1) }];
    await h.store.write(value);
  }
  const entries = await h.store.birdHistory.list();
  assert.equal(entries.length, historyRetention);
  assert.equal(entries.at(-1).revision, 1);
  assert.equal(entries.at(-1).label, "Base");
  await assert.rejects(h.store.birdHistory.read(2), { code: "BIRD_HISTORY_MISSING" });
  for (const entry of entries.slice(0,-1)) {
    const saved = await h.store.birdHistory.read(entry.revision);
    assert.equal(saved.birdExtensions[0].epilogue, "# revision " + entry.revision);
  }
  const state = await h.store.read();
  const stale = await reviewed(h, restore(h.store.revisionOf(state), 1), history + "/restore");
  const next = structuredClone(state);
  next.nodes[0].socketPath = "/run/bird/other.ctl";
  const latest = await h.store.replace(state, next);
  h.calls.length = 0;
  assert.equal((await h.request("POST", history + "/restore", stale)).statusCode, 409);
  const wrong = await h.request("POST", history + "/restore/preview", restore(h.store.revisionOf(latest), 1));
  assert.equal(wrong.statusCode, 409, wrong.body);
  assert.equal(wrong.json().code, "BIRD_HISTORY_SCOPE");
  assert.equal(h.calls.length, 0);
});

test("file verification on SSH sends path and expected digest only, not configuration contents", async () => {
  const state = validateInventory({ nodes: [{
    id: "one", name: "test", transport: "ssh", deploymentMode: "include", sshUser: "birdbox", sshHost: "example.invalid",
    routerId: "192.0.2.1",
  }], birdExtensions: [example] });
  const node = state.nodes[0];
  const bundle = configBundleForNode(state, node);
  bundle.resources.push({ relativePath: "define_foo.conf", content: "fixture-content" });
  const result = await withNodeConnections(async () => {
    configureManagedSsh({ identityFile: "/fixture/identity", knownHostsFile: "/fixture/known_hosts" });
    return compareManagedFiles(node, bundle, 1);
  }, async (exe, args, _opts, stdin) => {
    assert.equal(exe, "ssh");
    assert.doesNotMatch(stdin, /fixture-content|lab_import|lab_rip/);
    assert.equal(stdin.trim().split("\n").length, 2);
    execFileSync("sh", ["-n"], { input: args.at(-1) });
    return { stdout: "match\nmissing\nincluded", stderr: "" };
  });
  assert.equal(result.matched, false);
  assert.equal(result.files[1].name, "define_foo.conf");
  assert.equal(result.files[1].status, "missing");
});

test("the BIRD configuration editor examples parse together in a generated include", { skip: nativeBirdSkipReason({ requireV2: true }) }, async t => {
  const h = await setupResourceApi(t);
  const current = await h.store.read();
  const dir = await mkdtemp(join(tmpdir(), "birdbox-examples-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "bird.conf");
  const extension = emptyBirdExtension("one");
  for (const [key, fragments] of Object.entries(examples)) {
    for (const [label, code] of Object.entries(fragments)) {
      const candidate = { ...extension, [key]: extension[key] + "\n" + code };
      const state = validateInventory({ ...current, birdExtensions: [candidate] });
      const source = "router id 192.0.2.1;\nprotocol device {}\n" + configForNode(state, state.nodes[0]);
      await writeFile(path, source);
      try { await parseBirdConfig(path); } catch (error) {
        const line = Number(/:(\d+):\d+ /.exec(error.stderr)?.[1]);
        const failing = source.split("\n")[line - 1];
        if (label.startsWith("BMP") && failing === "protocol bmp lab_bmp {"
          && /:10 syntax error, unexpected CF_SYM_UNDEFINED/.test(error.stderr)) {
          t.diagnostic("Local BIRD does not include BMP. Continue validating all other examples.");
          continue;
        }
        throw new Error(error.stderr + failing);
      }
      Object.assign(extension, candidate);
    }
  }
});

test("the native parser accepts the exact ROA and ASPA filter expressions emitted for eval",
  { skip: nativeBirdSkipReason({ requireV2: true }) }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "birdbox-validation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "bird.conf");
  const commands = [
    birdCommand("roa-check", { table: "T_R4", asn: "64512", target: "192.0.2.0/24" }),
    birdCommand("roa-check", { table: "T_R6", asn: "4200000000", target: "2001:db8::/32" }),
    birdCommand("aspa-check", { table: "T_ASPA", path: "64500,64501,64502", direction: "upstream" }),
    birdCommand("aspa-check", { table: "T_ASPA", path: "64512,64513", direction: "downstream" }),
  ];
  const lines = commands.map(c => "  print " + c.text.slice("eval ".length) + ";");
  await writeFile(path, ["router id 192.0.2.1;", "protocol device {}", "roa4 table T_R4;", "roa6 table T_R6;", "aspa table T_ASPA;",
    "function ops_validation() {", ...lines, "}", ""].join("\n"));
  await parseBirdConfig(path);
});

test("offline repair never starts a daemon or mutates rules, and durable recovery uses the same stopped-service protocol", async t => {
  const h = await setupResourceApi(t);
  const original = await h.store.read();
  const plan = { action: "repair", nodeId: "one", inventoryRevision: 1 };
  const endpointPreview = endpoint + "/preview";
  assert.equal((await h.request("POST", endpointPreview, { ...plan, extension: example })).statusCode, 400);
  let mode = "active";
  h.failures.set("one:bird.repair", params => {
    if (mode === "active") return "BIRD 服务尚未停止";
    if (params.phase === "stage" && mode !== "missing") {
      return { ok: true, stdout: "", stderr: "", result: { rollbackPrepared: params.deploymentId } };
    }
    if (mode === "fail") return "模拟节点中断";
    return { ok: true, stdout: "", stderr: "" };
  });
  const blocked = await h.request("POST", endpointPreview, plan);
  assert.equal(blocked.json().valid, false);
  mode = "missing";
  const noMarker = await reviewed(h, plan);
  const missing = await h.request("POST", endpoint, noMarker);
  assert.equal(missing.statusCode, 409, missing.body);
  assert.ok(h.calls.every(c => c.params.phase === "stage"));
  mode = "fail";
  const ticket = await reviewed(h, plan);
  const failed = await h.request("POST", endpoint, ticket);
  assert.ok(failed.statusCode >= 500, failed.body);
  const record = (await h.deploymentService.readJournal()).active;
  assert.equal(record.offlineRepair, true);
  assert.deepEqual(record.rollbackPreparedNodeIds, ["one"]);
  assert.equal(record.direction, "rollback");
  assert.equal(record.resync, undefined);
  for (const invalid of [
    { resync: true }, { rollbackPreparedNodeIds: [] }, { ruleTransactionNodeIds: ["one"] },
    { after: { ...record.after, birdExtensions: [example] } },
  ]) {
    assert.throws(() => readDeploymentJournal({ version: 1, active: { ...record, ...invalid } }), /离线修复/);
  }
  mode = "ready";
  await h.deploymentService.recover();
  assert.equal((await h.deploymentService.readJournal()).active, null);
  assert.equal(h.calls.at(-1).params.phase, "rollback");
  assert.equal(h.calls.at(-1).params.deploymentId, record.id);
  const repaired = await h.request("POST", endpoint, await reviewed(h, plan));
  assert.equal(repaired.statusCode, 200, repaired.body);
  assert.equal(repaired.json().action, "repair");
  assert.deepEqual(repaired.json().deployment.nodeIds, ["one"]);
  assert.equal(repaired.json().inventoryRevision, 2);
  assert.ok(h.calls.every(call => call.method === "bird.repair" && call.nodeId === "one"));
  assert.deepEqual(await h.store.read(), original);
  assert.deepEqual(await h.store.birdHistory.list(), []);
});

test("pinned versions cannot redeploy a retired node after its ID and paths are reused", async t => {
  const h = await setupResourceApi(t);
  const original = await h.store.read();
  const base = await h.store.replace(original, { ...original, birdExtensions: [example] });
  const label = { inventoryRevision: 2, revision: 2, previous: null, label: "Before replacement" };
  assert.equal((await h.request("POST", history + "/label", label)).statusCode, 200);
  const removed = await h.store.replace(base, forgetNode(structuredClone(base), base.nodes[0]));
  const live = await h.store.replace(removed, structuredClone(original));
  const version = h.store.revisionOf(live);
  const list = (await h.request("GET", history)).json();
  assert.equal(list.entries.find(item => item.revision === 2).scopeChanged, true);
  assert.equal(list.entries.find(item => item.revision === 3).scopeChanged, undefined);
  assert.equal(list.entries.some(item => "nodeIds" in item), false);
  assert.equal((await h.request("GET", endpoint + "?revision=2")).json().extension.epilogue, example.epilogue);
  const preview = await h.request("POST", history + "/restore/preview", restore(version, 2));
  assert.equal(preview.statusCode, 409, preview.body);
  assert.equal(preview.json().code, "BIRD_HISTORY_SCOPE");
  assert.equal(h.calls.length, 0);
  assert.equal((await h.store.read()).birdExtensions, undefined);
});

test("concurrent labels have a single winner, and a stale inventory cannot rename the pinned snapshot", async t => {
  const { store } = await setupResourceApi(t);
  const current = await store.read();
  const labels = await Promise.allSettled(["One", "Two"].map(label =>
    store.birdHistory.label(current, 1, 1, label, null)));
  assert.equal(labels.filter(item => item.status === "fulfilled").length, 1);
  assert.match(labels.find(item => item.status === "rejected").reason.code, /^(STATE_CONFLICT|BIRD_HISTORY_CHANGED)$/);
  const [winner] = await store.birdHistory.list();
  assert.ok(["One", "Two"].includes(winner.label));
  await store.replace(current, { ...current, birdExtensions: [example] });
  await assert.rejects(store.birdHistory.label(current, 1, 1, "Stale", winner.label), { code: "STATE_CONFLICT" });
  assert.equal((await store.birdHistory.list())[0].label, winner.label);
  assert.deepEqual(await store.birdHistory.read(1), current);
});

test("a lost acknowledgement checks both snapshot and directory before confirming the inventory commit", async t => {
  const { store, database } = await setupResourceApi(t);
  const current = await store.read();
  const replace = database.replaceState.bind(database);
  const keys = [];
  database.replaceState = async (key, revision, value, ...others) => {
    await replace(key, revision, value, ...others);
    keys.push([key, ...others.map(item => item.key)]);
    throw new Error("simulated reply loss after commit");
  };
  const next = await store.replace(current, { ...current, birdExtensions: [example] });
  assert.equal(store.revisionOf(next), 2);
  assert.deepEqual(keys[0], ["inventory", "inventory_bird_history", "inventory_bird_history_0"]);
  assert.deepEqual(await store.birdHistory.read(1), current);
  const list = await store.birdHistory.label(next, 2, 2, "After change", null);
  assert.equal(list[0].label, "After change");
  assert.deepEqual(await store.birdHistory.read(2), next);
  assert.equal(keys.length, 2);
  assert.equal(store.revisionOf(await store.read()), 2);
});

test("history fails closed when a slot generation or the directory no longer agrees", async t => {
  const { store, database } = await setupResourceApi(t);
  const current = await store.read();
  const next = await store.replace(current, { ...current, birdExtensions: [example] });
  const slot = await database.readState("inventory_bird_history_0");
  await database.replaceState("inventory_bird_history_0", slot.revision, slot.value);
  await assert.rejects(store.birdHistory.read(1), { code: "BIRD_HISTORY_CHANGED" });
  const index = await database.readState("inventory_bird_history");
  index.value.entries.push(index.value.entries[0]);
  await database.replaceState("inventory_bird_history", index.revision, index.value);
  await assert.rejects(store.replace(next, current), { code: "BIRD_HISTORY_INVALID" });
  assert.deepEqual(await store.read(), next);
});

test("direct mutations follow the same history and retirement rules without rerunning callbacks", async t => {
  const { store } = await setupResourceApi(t);
  const initial = await store.read();
  const calls = [];
  const failed = store.mutate(() => { throw new Error("canceled"); });
  const edits = ["A", "B"].map(label => store.mutate(draft => {
    calls.push(label);
    draft.birdExtensions = [{ ...example, epilogue: "# " + label }];
    return label;
  }));
  await assert.rejects(failed, /canceled/);
  assert.deepEqual((await Promise.all(edits)).map(item => item.result), ["A", "B"]);
  assert.deepEqual(calls, ["A", "B"]);
  assert.deepEqual(await store.birdHistory.read(1), initial);
  assert.equal((await store.birdHistory.read(2)).birdExtensions[0].epilogue, "# A");
  await store.mutate(draft => { draft.nodes[0].socketPath = "/run/bird/other.ctl"; });
  await store.mutate(draft => { draft.nodes[0].socketPath = initial.nodes[0].socketPath; });
  await assert.rejects(store.birdHistory.read(2, true), { code: "BIRD_HISTORY_SCOPE" });
  const once = [];
  await assert.rejects(store.mutate(async draft => {
    once.push(1);
    const other = await store.read();
    await store.replace(other, { ...other, birdExtensions: [example] });
    delete draft.birdExtensions;
  }), { code: "STATE_CONFLICT" });
  assert.equal(once.length, 1);
  assert.equal((await store.read()).birdExtensions[0].epilogue, example.epilogue);
});
