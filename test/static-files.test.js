import test from "node:test";
import assert from "node:assert/strict";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { staticFiles } from "../src/http/static-files.js";

async function staticSite(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "birdbox-static-"));
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  app.get("/*", staticFiles(root, "1.0.0-alpha"));
  await mkdir(path.join(root, "migrated"));
  await writeFile(path.join(root, "index.html"), [
    '<link href="/styles.css?v=__BIRDBOX_VERSION__">',
    '<script src="/migrated/app-root.js?v=__BIRDBOX_VERSION__"></script>',
  ].join("\n"));
  await writeFile(path.join(root, "styles.css"), "body {}");
  const file = path.join(root, "migrated/app-root.js");
  await writeFile(file, "first");
  return { app, file };
}

test("a same-version rebuild invalidates only changed asset URLs and the HTML validator", async t => {
  const { app, file } = await staticSite(t);
  const page = await app.inject("/");
  const urls = html => [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]);
  const [style, script] = urls(page.body);
  assert.equal(page.headers["cache-control"], "no-cache");
  assert.match(script, /^\/migrated\/app-root\.js\?v=1\.0\.0-alpha-[a-f0-9]{32}$/);
  const current = await app.inject(script);
  assert.equal(current.body, "first");
  assert.match(current.headers["cache-control"], /immutable/);
  const conditional = await app.inject({ url: script, headers: { "if-none-match": current.headers.etag } });
  assert.equal(conditional.statusCode, 304);
  assert.equal(conditional.body, "");
  assert.equal(conditional.headers["cache-control"], current.headers["cache-control"]);
  const indexOptions = { url: "/", headers: { "if-none-match": page.headers.etag } };
  assert.equal((await app.inject(indexOptions)).statusCode, 304);

  await writeFile(file + ".new", "other");
  await rename(file + ".new", file);
  const next = await app.inject(indexOptions);
  assert.equal(next.statusCode, 200);
  const [same, changed] = urls(next.body);
  assert.equal(same, style);
  assert.notEqual(changed, script);
  const rebuilt = await app.inject(changed);
  assert.equal(rebuilt.body, "other");
  assert.match(rebuilt.headers["cache-control"], /immutable/);
  for (const url of [script, "/styles.css", "/styles.css?v=1.0.0-alpha"]) {
    assert.equal((await app.inject(url)).headers["cache-control"], "no-cache");
  }
});

test("static handling returns bounded errors for invalid paths, missing entries and directories", async t => {
  const { app, file } = await staticSite(t);
  await rm(file);
  assert.equal((await app.inject("/")).statusCode, 200);
  for (const url of ["/migrated", "/migrated/app-root.js", "/bad%ZZ", "/%00", "/%2e%2e%2fpackage.json"]) {
    const response = await app.inject(url);
    assert.ok([400, 403, 404].includes(response.statusCode), url + " " + response.statusCode);
  }
});

test("static compression respects client preferences and caches each representation independently", async t => {
  const { app, file } = await staticSite(t);
  const original = "/* 浏览器静态资源 */\n".repeat(200);
  await writeFile(file, original);
  const page = await app.inject({ url: "/", headers: { "accept-encoding": "br, gzip" } });
  assert.equal(page.headers["content-encoding"], undefined);
  const url = page.body.match(/src="([^"]+)"/)[1];
  const request = (accepted, headers = {}, method = "GET") => app.inject({
    url, method, headers: { "accept-encoding": accepted, ...headers },
  });
  const [plain, compressed, br, alsoBr] = await Promise.all([
    request("identity"), request("deflate, GZIP;q=1, br;q=0.5"), request("gzip, br"), request("gzip;q=0,*"),
  ]);
  assert.equal(plain.body, original);
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.equal(br.headers["content-encoding"], "br");
  assert.ok(br.rawPayload.equals(alsoBr.rawPayload));
  assert.equal(br.headers.etag, alsoBr.headers.etag);
  assert.equal(brotliDecompressSync(br.rawPayload).toString(), original);
  assert.equal(gunzipSync(compressed.rawPayload).toString(), original);
  assert.equal(new Set([plain, compressed, br].map(reply => reply.headers.etag)).size, 3);
  for (const reply of [plain, compressed, br]) {
    assert.equal(reply.headers.vary, "Accept-Encoding");
    assert.match(reply.headers["cache-control"], /immutable/);
    assert.match(reply.headers["content-type"], /javascript/);
  }
  const head = await request("br", {}, "HEAD");
  assert.equal(head.headers.etag, br.headers.etag);
  assert.equal(head.headers["content-encoding"], "br");
  assert.equal(head.body, "");
  assert.equal((await request("gzip, br;q=0", { "if-none-match": br.headers.etag })).statusCode, 200);
  const revalidated = await request("br", { "if-none-match": `"stale", W/${br.headers.etag}` });
  assert.equal(revalidated.statusCode, 304);
  assert.equal(revalidated.headers.vary, "Accept-Encoding");
  assert.equal((await request("br;q=0,gzip;q=0,*;q=0.5")).body, original);
  assert.equal((await request("br;q=bad, gzip;q=0.4, identity;q=0.8")).body, original);
  assert.equal((await request("gzip;q=0, *;q=0")).statusCode, 406);
  await writeFile(file + ".next", original + "/* next */");
  await rename(file + ".next", file);
  const changed = await request("br", { "if-none-match": br.headers.etag });
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.headers["cache-control"], "no-cache");
  assert.equal(brotliDecompressSync(changed.rawPayload).toString(), original + "/* next */");
});

test("static file links can point to another public asset but never outside the public root", async t => {
  const { app, file } = await staticSite(t);
  const fixture = await mkdtemp(path.join(os.tmpdir(), "birdbox-private-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await writeFile(path.join(fixture, "private.js"), "private fixture");
  const root = path.dirname(path.dirname(file));
  await symlink("migrated/app-root.js", path.join(root, "alias.js"));
  await symlink(fixture, path.join(root, "outside"), "dir");
  assert.equal((await app.inject("/alias.js")).body, "first");
  assert.equal((await app.inject("/outside/private.js")).statusCode, 404);
});

test("only fingerprinted build chunks bypass revalidation when imported without a version query", async t => {
  const { app, file } = await staticSite(t);
  const chunks = path.join(path.dirname(file), "chunks");
  await mkdir(chunks);
  for (const extension of ["js", "css"]) {
    for (const base of ["audit-DWqQ2h2_x-zX", "audit", "audit-testing"]) {
      const name = base + "." + extension;
      await writeFile(path.join(chunks, name), extension === "css" ? "body {}" : "export {};");
      const result = await app.inject("/migrated/chunks/" + name);
      assert.equal(result.statusCode, 200);
      const immutable = base === "audit-DWqQ2h2_x-zX";
      assert.equal(result.headers["cache-control"], immutable ? "public, max-age=31536000, immutable" : "no-cache");
    }
  }
});
