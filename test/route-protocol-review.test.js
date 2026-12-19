import test from "node:test";
import assert from "node:assert/strict";
import { setupResourceApi } from "./helpers/resource-api.js";

const pipe = {
  label: "Pipe", name: "route_pipe", nodeIds: ["one"], family: "ipv4",
  table: { name: "master4", source: "existing" }, peerTable: { name: "api_peer", source: "managed" },
};
const route = {
  label: "Static", name: "route_static", nodeId: "one", family: "ipv4",
  routes: [{ id: "route", prefix: "198.51.100.0/24", type: "blackhole" }],
};
const accept = preview => ({
  ...preview.resource, previewId: preview.previewId, inventoryRevision: preview.inventoryRevision,
  mode: "apply", candidateHash: preview.candidateHash,
});

for (const [path, draft, stale] of [["pipes", pipe, "PIPE_PREVIEW_STALE"], ["statics", route, "STATIC_PREVIEW_STALE"]]) {
  test(`${path} rejects mismatched reviews and stale previews, saves and deletes before node contact`, async t => {
    const h = await setupResourceApi(t);
    const url = `/api/${path}`;
    const revision = (await h.request("GET", "/api/dashboard")).json().inventoryRevision;
    assert.equal(revision, h.store.revisionOf(await h.store.read()));
    const preview = (await h.request("POST", url + "/preview", { ...draft, inventoryRevision: revision })).json();
    assert.equal(preview.valid, true);
    const body = accept(preview);
    h.calls.length = 0;
    for (const change of [{ label: "not reviewed" }, { previewId: null }, { candidateHash: "wrong" }]) {
      const result = await h.request("POST", url, { ...body, ...change });
      assert.equal(result.statusCode, 409);
      assert.equal(result.json().code, stale);
    }
    assert.equal(h.calls.length, 0);
    const created = await h.request("POST", url, body);
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().resource.id, preview.resource.id);
    assert.equal(created.json().inventoryRevision, revision + 1);
    const editURL = url + "/" + preview.resource.id;
    const before = await h.store.read();
    h.calls.length = 0;
    for (const [method, endpoint] of [["POST", url + "/preview"], ["PUT", editURL], ["DELETE", editURL]]) {
      const result = await h.request(method, endpoint, { id: preview.resource.id, inventoryRevision: revision });
      assert.equal(result.statusCode, 409, result.body);
      assert.equal(result.json().code, "STATE_CONFLICT");
    }
    assert.equal(h.calls.length, 0);
    assert.deepEqual(await h.store.read(), before);
    assert.equal((await h.request("DELETE", editURL, { inventoryRevision: revision + 1 })).statusCode, 200);
  });
}

test("the first of multiple Pipes keeps its position during preview and apply", async t => {
  const h = await setupResourceApi(t);
  const first = (await h.service.createPipe(pipe)).payload.resource;
  await h.service.createPipe({ ...pipe, name: "second_pipe", peerTable: { name: "second_peer", source: "managed" } });
  h.calls.length = 0;
  const metadata = (await h.service.previewPipe({ id: first.id, label: "metadata only" })).payload;
  assert.equal(metadata.valid, true);
  assert.equal(metadata.configs[0].checked, false);
  assert.equal(h.calls.length, 0);
  const edit = (await h.service.previewPipe({ id: first.id, name: "first_renamed" })).payload;
  const updated = await h.service.updatePipe(first.id, accept(edit));
  assert.equal(updated.payload.resource.id, first.id);
  assert.equal(h.calls.find(call => call.method === "bird.apply").params.config, edit.configs[0].config);
});

test("a disabled Pipe still checks its enabled configuration, and failed checks never mint a usable review", async t => {
  const h = await setupResourceApi(t);
  h.failures.set("one:bird.stage", params => params.config.includes("protocol pipe route_pipe") ? "invalid when enabled" : null);
  const preview = (await h.service.previewPipe({ ...pipe, enabled: false })).payload;
  assert.equal(preview.valid, false);
  await assert.rejects(h.service.createPipe(accept(preview)), { code: "PIPE_PREVIEW_STALE" });
  await assert.rejects(h.service.createPipe({ ...pipe, enabled: false }), /invalid when enabled/);
  assert.equal(h.calls.some(call => call.method === "bird.apply"), false);
  assert.deepEqual((await h.store.read()).pipeProtocols, []);
});
