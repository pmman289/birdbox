import { authStatus } from "../auth-state.js";
import { fail } from "../errors.js";
import { jsonBody, jsonReply } from "./admin-json.js";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";

import { markAuthenticated, requireAuthentication, requestSessionToken, sessionCookie, type SessionOptions } from "./request-session.js";
import { installAuthAttempts } from "./auth-attempts.js";

interface AuthRouteOptions extends SessionOptions {
  setupToken?: string | null;
}

function setupTokenMatches(value: unknown, setupToken: AuthRouteOptions["setupToken"]): boolean {
  if (!setupToken) return true;
  return typeof value === "string" && timingSafeEqual(
    createHash("sha256").update(value).digest(), createHash("sha256").update(setupToken).digest(),
  );
}

function authSessionContext(request: FastifyRequest): { address: string; userAgent: string | string[] } {
  return {
    address: request.ip ?? request.socket.remoteAddress ?? "",
    userAgent: request.headers["user-agent"] ?? "",
  };
}

export const authRoutes: FastifyPluginAsync<AuthRouteOptions> = async (app, options) => {
  const { setupToken } = options;
  installAuthAttempts(app);

  // The committed session is the receipt. An extra status read can fail
  // after password rotation has already invalidated the previous cookie.
  function signedIn(request: FastifyRequest, reply: FastifyReply, token: string, status: 200 | 201) {
    markAuthenticated(request);
    return jsonReply(reply, status, { ok: true, ...authStatus(true, true) }, {
      "set-cookie": sessionCookie(request, token, options.secureCookieSetting),
    });
  }

  // Keep the actor for failed administrative attempts, including a valid
  // session with an incorrect current password. Writes re-check inside CAS.
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url;
    if (route === "/api/auth/password" || route === "/api/auth/sessions" || route === "/api/auth/sessions/:sessionId") {
      if (!await requireAuthentication(request, reply, options)) return reply;
    }
  });

  app.get("/api/auth/status", async (request, reply) => {
    const status = await options.authStore.status(requestSessionToken(request));
    return jsonReply(reply, 200, setupToken ? { ...status, setupTokenRequired: true } : status);
  });

  app.post("/api/auth/setup", async (request, reply) => {
    const body = jsonBody(request);
    if (!setupTokenMatches(body.setupToken, setupToken)) fail(403, "初始化令牌不正确", "SETUP_TOKEN_INVALID");
    const token = await options.authStore.setup(body.password, body.confirmation, authSessionContext(request));
    return signedIn(request, reply, token, 201);
  });

  app.post("/api/auth/login", async (request, reply) => {
    const token = await options.authStore.login(jsonBody(request).password, authSessionContext(request));
    if (!token) fail(401, "密码不正确", "AUTH_INVALID");
    return signedIn(request, reply, token, 200);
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
    return signedIn(request, reply, nextToken, 200);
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
