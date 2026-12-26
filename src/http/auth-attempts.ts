import type { FastifyInstance, FastifyRequest } from "fastify";
import { fail } from "../errors.js";

const WINDOW_MS = 5 * 60 * 1000;
const PER_SOURCE = 5;
const MAX_SOURCES = 10_000;
const verificationErrors = new Set(["AUTH_INVALID", "SETUP_TOKEN_INVALID", "CURRENT_PASSWORD_INVALID"]);

interface Attempt {
  started: number;
  failed: boolean;
}

/** Keep in-flight reservations distinct from failed credentials. A concurrent
 * success clears old failures, never the slots of requests still being read. */
export class AttemptWindow {
  readonly #bySource = new Map<string, Attempt[]>();
  #lastPrune = 0;

  reserve(key: string, now = Date.now()) {
    if (now - this.#lastPrune >= 30_000) {
      for (const [name, attempts] of this.#bySource) {
        if (attempts.every(item => now - item.started >= WINDOW_MS)) this.#bySource.delete(name);
      }
      this.#lastPrune = now;
    }
    const active = this.#bySource.get(key)?.filter(item => now - item.started < WINDOW_MS) ?? [];
    if (active.length >= PER_SOURCE) {
      return { retryAfter: Math.max(1, Math.ceil((active[0]!.started + WINDOW_MS - now) / 1000)) };
    }
    if (!this.#bySource.has(key) && this.#bySource.size >= MAX_SOURCES) return { retryAfter: 30 };

    const attempt: Attempt = { started: now, failed: false };
    this.#bySource.set(key, [...active, attempt]);
    return {
      finish: (outcome: "cancel" | "failure" | "success") => {
        const current = this.#bySource.get(key);
        if (!current?.includes(attempt) || attempt.failed) return;
        if (outcome === "failure") {
          attempt.failed = true;
          return;
        }
        const index = current.indexOf(attempt);
        const keep = current.filter((item, position) =>
          item !== attempt && (outcome !== "success" || !item.failed || position > index));
        if (keep.length) this.#bySource.set(key, keep);
        else this.#bySource.delete(key);
      },
    };
  }
}

export function installAuthAttempts(app: FastifyInstance): void {
  const windows = new Map([
    ["/api/auth/login", new AttemptWindow()],
    ["/api/auth/setup", new AttemptWindow()],
    ["/api/auth/password", new AttemptWindow()],
  ]);
  type Result = "cancel" | "failure" | "success";
  const reservations = new WeakMap<FastifyRequest, (outcome: Result) => void>();
  const finish = (request: FastifyRequest, outcome: Result) => {
    reservations.get(request)?.(outcome);
    reservations.delete(request);
  };

  app.addHook("onRequest", async (request, reply) => {
    const window = windows.get(request.routeOptions.url ?? "");
    if (!window) return;
    const slot = window.reserve(request.ip || request.socket.remoteAddress || "unknown");
    if (!slot.finish) {
      reply.header("retry-after", String(slot.retryAfter));
      fail(429, "登录尝试过多，请稍后再试", "AUTH_RATE_LIMITED");
    }
    reservations.set(request, slot.finish);
  });
  app.addHook("onError", async (request, _reply, error) => {
    finish(request, verificationErrors.has(error.code) ? "failure" : "cancel");
  });
  app.addHook("onRequestAbort", async request => finish(request, "cancel"));
  app.addHook("onSend", async (request, reply, payload) => {
    finish(request, reply.statusCode < 400 ? "success" : "cancel");
    return payload;
  });
}
