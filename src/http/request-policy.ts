import type { FastifyInstance, FastifyRequest } from "fastify";

import { isReviewRequest, REVIEW_REQUEST_HEADER, validReviewId } from "../../packages/contracts/src/review-request.js";
import { fail } from "../errors.js";

const headers = {
  "content-security-policy": "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

export function requestPath(request: FastifyRequest): string {
  // Preserve the actual API path for auditing but never include a query string.
  return request.url.split("?", 1)[0] || "/";
}

function permittedOrigin(request: FastifyRequest): boolean {
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const raw = request.headers.origin;
  // Command line clients and Agents authenticate without a browser Origin.
  if (raw === undefined) return true;
  const host = request.headers.host;
  if (!host || !/^https?:\/\/[^/?#@\\\s]+$/i.test(raw)) return false;
  try {
    const origin = new URL(raw);
    // A TLS-terminating proxy may preserve Host without forwarding the scheme.
    if (request.protocol === "https" && origin.protocol !== "https:") return false;
    return origin.origin === new URL(origin.protocol + "//" + host).origin;
  } catch {
    return false;
  }
}

/** Enforce a finite shape before an object reaches recursive normalizers.
 * Keep JSON parsing and its prototype checks in Fastify. */
function validShape(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(child => validShape(child, depth + 1));
  for (const child of Object.values(value)) {
    if (!validShape(child, depth + 1)) return false;
  }
  return true;
}

export function installRequestPolicy(app: FastifyInstance): void {
  const parse = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    // Existing DELETE and logout clients send an empty body with a JSON header.
    if (!body.length) return done(null, {});
    parse(request, typeof body === "string" ? body : body.toString("utf8"), done);
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.headers(headers).header("x-request-id", request.id);
    if (!request.url.startsWith("/api/")) return;
    reply.header("cache-control", "no-store");
    const review = request.headers[REVIEW_REQUEST_HEADER];
    if (validReviewId(review) && isReviewRequest(request.method, requestPath(request))) {
      reply.header(REVIEW_REQUEST_HEADER, review);
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && !permittedOrigin(request)) {
      fail(403, "请求来源不受信任", "ORIGIN_DENIED");
    }
  });
  app.addHook("preValidation", async request => {
    if (!request.url.startsWith("/api/")) return;
    if (Object.values(request.query as Record<string, unknown>).some(value => typeof value !== "string")) {
      fail(400, "查询参数不能重复", "INVALID_QUERY");
    }
    if (!validShape(request.body)) fail(400, "JSON 嵌套过深或包含无效数字", "INVALID_JSON_BODY");
  });
}
