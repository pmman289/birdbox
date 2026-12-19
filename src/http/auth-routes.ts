import { fail } from "../errors.js";
import { jsonBody, jsonReply } from "./admin-json.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";

import { markAuthenticated, requestSessionToken, sessionCookie, type SessionOptions } from "./request-session.js";

interface LoginAttempt {
  id: number;
  timestamp: number;
}

interface LoginReservation {
  key: string;
  id: number;
}

declare module "fastify" {
  interface FastifyRequest {
    loginReservation: LoginReservation | null;
  }
}

const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_ATTEMPT_LIMIT = 5;
const MAX_LOGIN_FAILURE_KEYS = 10_000;

interface AuthRouteOptions extends SessionOptions {
  setupToken?: string | null;
}

function setupTokenMatches(value: unknown, setupToken: AuthRouteOptions["setupToken"]): boolean {
  if (!setupToken) return true;
  return typeof value === "string" && timingSafeEqual(
    createHash("sha256").update(value).digest(), createHash("sha256").update(setupToken).digest(),
  );
}

function loginAttemptKey(request: FastifyRequest): string {
  return request.ip ?? request.socket.remoteAddress ?? "unknown";
}

function authSessionContext(request: FastifyRequest): { address: string; userAgent: string | string[] } {
  return {
    address: request.ip ?? request.socket.remoteAddress ?? "",
    userAgent: request.headers["user-agent"] ?? "",
  };
}

export const authRoutes: FastifyPluginAsync<AuthRouteOptions> = async (app, options) => {
  const { setupToken } = options;
  const loginFailures = new Map<string, LoginAttempt[]>();
  let loginAttemptSequence = 0;
  let lastLoginFailurePruneAt = 0;

  const activeLoginFailures = (request: FastifyRequest): LoginAttempt[] => {
    const key = loginAttemptKey(request);
    const now = Date.now();
    const recent = (loginFailures.get(key) ?? []).filter((attempt) => now - attempt.timestamp < LOGIN_ATTEMPT_WINDOW_MS);
    if (recent.length) loginFailures.set(key, recent);
    else loginFailures.delete(key);
    return recent;
  };

  const pruneLoginFailureKeys = (): void => {
    const now = Date.now();
    if (loginFailures.size < MAX_LOGIN_FAILURE_KEYS && now - lastLoginFailurePruneAt < 60_000) return;
    for (const [key, attempts] of loginFailures) {
      const recent = attempts.filter((attempt) => now - attempt.timestamp < LOGIN_ATTEMPT_WINDOW_MS);
      if (recent.length) loginFailures.set(key, recent);
      else loginFailures.delete(key);
    }
    lastLoginFailurePruneAt = now;
  };

  const reserveLoginAttempt = (request: FastifyRequest): LoginReservation => {
    pruneLoginFailureKeys();
    const key = loginAttemptKey(request);
    const recent = activeLoginFailures(request);
    if (recent.length >= LOGIN_ATTEMPT_LIMIT || (!loginFailures.has(key) && loginFailures.size >= MAX_LOGIN_FAILURE_KEYS)) {
      fail(429, "登录尝试过多，请稍后再试", "AUTH_RATE_LIMITED");
    }
    const reservation = { id: ++loginAttemptSequence, timestamp: Date.now() };
    loginFailures.set(key, [...recent, reservation]);
    return { key, id: reservation.id };
  };

  const cancelLoginAttempt = (reservation: LoginReservation): void => {
    const remaining = (loginFailures.get(reservation.key) ?? []).filter((attempt) => attempt.id !== reservation.id);
    if (remaining.length) loginFailures.set(reservation.key, remaining);
    else loginFailures.delete(reservation.key);
  };

  const clearLoginFailures = (request: FastifyRequest): void => {
    loginFailures.delete(loginAttemptKey(request));
  };

  const loginOnRequest = async (request: FastifyRequest): Promise<void> => {
    request.loginReservation = reserveLoginAttempt(request);
  };

  const loginOnError = async (request: FastifyRequest): Promise<void> => {
    if (!request.loginReservation) return;
    cancelLoginAttempt(request.loginReservation);
    request.loginReservation = null;
  };

  app.get("/api/auth/status", async (request, reply) => {
    const status = await options.authStore.status(requestSessionToken(request));
    return jsonReply(reply, 200, setupToken ? { ...status, setupTokenRequired: true } : status);
  });

  app.post("/api/auth/setup", async (request, reply) => {
    const body = jsonBody(request);
    if (!setupTokenMatches(body.setupToken, setupToken)) fail(403, "初始化令牌不正确", "SETUP_TOKEN_INVALID");
    const token = await options.authStore.setup(body.password, body.confirmation, authSessionContext(request));
    markAuthenticated(request);
    return jsonReply(reply, 201, { ok: true, ...await options.authStore.status(token) }, {
      "set-cookie": sessionCookie(request, token, options.secureCookieSetting),
    });
  });

  app.post("/api/auth/login", { onRequest: loginOnRequest, onError: loginOnError }, async (request, reply) => {
    const reservation = request.loginReservation ?? reserveLoginAttempt(request);
    let token: string | null;
    try {
      token = await options.authStore.login(jsonBody(request).password, authSessionContext(request));
    } catch (error) {
      cancelLoginAttempt(reservation);
      request.loginReservation = null;
      throw error;
    }
    if (!token) {
      request.loginReservation = null;
      fail(401, "密码不正确", "AUTH_INVALID");
    }
    clearLoginFailures(request);
    request.loginReservation = null;
    markAuthenticated(request);
    return jsonReply(reply, 200, { ok: true, ...await options.authStore.status(token) }, {
      "set-cookie": sessionCookie(request, token, options.secureCookieSetting),
    });
  });

  app.post("/api/auth/password", async (request, reply) => {
    const body = jsonBody(request);
    const token = requestSessionToken(request);
    const nextToken = await options.authStore.changePassword(
      token,
      body.currentPassword,
      body.password,
      body.confirmation,
      authSessionContext(request),
    );
    markAuthenticated(request);
    return jsonReply(reply, 200, { ok: true, ...await options.authStore.status(nextToken) }, {
      "set-cookie": sessionCookie(request, nextToken, options.secureCookieSetting),
    });
  });

  app.get("/api/auth/sessions", async (request, reply) => {
    return jsonReply(reply, 200, { sessions: await options.authStore.listSessions(requestSessionToken(request)) });
  });

  app.delete("/api/auth/sessions", async (request, reply) => {
    const revoked = await options.authStore.revokeOtherSessions(requestSessionToken(request));
    markAuthenticated(request);
    return jsonReply(reply, 200, { ok: true, revoked });
  });

  app.delete<{ Params: { sessionId: string } }>("/api/auth/sessions/:sessionId", async (request, reply) => {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(request.params.sessionId)) {
      fail(404, "接口不存在", "NOT_FOUND");
    }
    const result = await options.authStore.revokeSession(requestSessionToken(request), request.params.sessionId);
    markAuthenticated(request);
    const headers: Record<string, string> = result.current
      ? { "set-cookie": sessionCookie(request, "", options.secureCookieSetting, 0) }
      : {};
    return jsonReply(reply, 200, { ok: true, current: result.current }, headers);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (await options.authStore.logout(requestSessionToken(request))) markAuthenticated(request);
    return jsonReply(reply, 200, { ok: true }, {
      "set-cookie": sessionCookie(request, "", options.secureCookieSetting, 0),
    });
  });
};
