import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { staticBody, staticEncoding } from "./static-encoding.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
// Vite reserves this directory for content-addressed, immutable chunks.
const HASHED_CHUNK = /^migrated\/chunks\/[\w-]+-[\w-]{12}\.(?:js|css)$/;
const COMPRESSIBLE = /\.(?:css|m?js)$/;
const VERSIONED_FILE = /\/((?:[\w-]+\/)*[\w-]+\.(?:css|m?js))\?v=__BIRDBOX_VERSION__/g;

function asset(content: Buffer) {
  return { content, hash: createHash("sha256").update(content).digest("hex").slice(0, 32) };
}

export function staticFiles(publicDirectory: string, version: string) {
  const root = path.resolve(publicDirectory);
  // Keep memory bounded independently of query strings, missing files and
  // changing entry points. The module imported by app-root is cacheable too.
  const cache = new Map<string, { stamp: string; pending: Promise<ReturnType<typeof asset>> }>();

  async function read(name: string) {
    const file = path.resolve(root, name);
    if (!file.startsWith(root + path.sep)) return null;
    const [base, resolved] = await Promise.all([fs.realpath(root), fs.realpath(file)]);
    if (!resolved.startsWith(base + path.sep)) return null;
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return null;
    if (!COMPRESSIBLE.test(name) || stat.size > 4 * 1024 * 1024) return asset(await fs.readFile(resolved));
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    const cached = cache.get(resolved);
    if (cached?.stamp === stamp) return cached.pending;
    if (cache.size >= 32 && !cached) cache.delete(cache.keys().next().value!);
    const pending = fs.readFile(resolved).then(asset);
    cache.set(resolved, { stamp, pending });
    try {
      return await pending;
    } catch (error) {
      if (cache.get(resolved)?.pending === pending) cache.delete(resolved);
      throw error;
    }
  }

  async function index(template: string) {
    const names = new Set(Array.from(template.matchAll(VERSIONED_FILE), match => match[1]!));
    const tokens = new Map<string, string>();
    await Promise.all(Array.from(names, async name => {
      try {
        const file = await read(name);
        if (file) tokens.set(name, `${version}-${file.hash}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }));
    return asset(Buffer.from(template.replace(VERSIONED_FILE, (_match, name: string) =>
      `/${name}?v=${encodeURIComponent(tokens.get(name) ?? version)}`)));
  }

  return async (request: FastifyRequest, reply: FastifyReply) => {
    let url: URL, name: string;
    try {
      url = new URL(request.raw.url ?? "/", "http://localhost");
      name = path.normalize(decodeURIComponent(url.pathname === "/" ? "index.html" : url.pathname.slice(1)));
    } catch {
      return reply.code(404).send();
    }
    if (name.includes("\0") || !path.resolve(root, name).startsWith(root + path.sep)) return reply.code(403).send();
    try {
      const file = await read(name);
      if (!file) return reply.code(404).send();
      const isIndex = name === "index.html";
      const resource = isIndex ? await index(file.content.toString("utf8")) : file;
      const compressible = COMPRESSIBLE.test(name);
      if (compressible) reply.header("vary", "Accept-Encoding");
      const encoding = compressible ? staticEncoding(request.headers["accept-encoding"], resource.content.length) : "identity";
      if (!encoding) return reply.code(406).send();
      const immutable = HASHED_CHUNK.test(name) || (!isIndex && url.searchParams.get("v") === `${version}-${resource.hash}`);
      const etag = encoding === "identity" ? `"${resource.hash}"` : `"${resource.hash}-${encoding}"`;
      reply.header("etag", etag).header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
      const tags = request.headers["if-none-match"]?.split(",").map(tag => tag.trim().replace(/^W\//, ""));
      if (tags?.includes(etag) || tags?.includes("*")) return reply.code(304).send();
      const content = await staticBody(resource, encoding);
      if (encoding !== "identity") reply.header("content-encoding", encoding);
      return reply.type(MIME_TYPES[path.extname(name)] ?? "application/octet-stream").send(content);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return reply.code(code === "ENOENT" || code === "EISDIR" ? 404 : 500).send();
    }
  };
}
