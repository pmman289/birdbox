import type { FastifyReply, FastifyRequest } from "fastify";
import { fail } from "../errors.js";
import { redactPayload } from "../inventory-redaction.js";

export function jsonBody(request: FastifyRequest): Record<string, unknown> {
  const value = request.body === undefined ? {} : request.body;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(400, "JSON 请求体必须是合法对象", "INVALID_JSON_BODY");
  }
  return value as Record<string, unknown>;
}

/** Browser-facing JSON only. Agent job payloads and script downloads have separate contracts. */
export function jsonReply(
  reply: FastifyReply, status: number, payload: unknown, headers: Record<string, string> = {},
): FastifyReply {
  if (readCancelled(reply)) return reply.hijack();
  return reply.code(status).headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  }).send(redactPayload(payload));
}

const responseSignals = new WeakMap<FastifyReply, AbortSignal>();

/** One cancellation signal for every read or preview using the same response.
 * Never use it to stop an apply, rollback, or other committed operation.
 */
export function readSignal(reply: FastifyReply): AbortSignal {
  const existing = responseSignals.get(reply);
  if (existing) return existing;
  const controller = new AbortController();
  responseSignals.set(reply, controller.signal);
  if (reply.raw.destroyed) controller.abort();
  else reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

export function readCancelled(reply: FastifyReply): boolean {
  return responseSignals.get(reply)?.aborted === true;
}

export function validId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) fail(404, "接口不存在");
  return value;
}
