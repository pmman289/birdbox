import { jsonReply } from "./admin-json.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AUTH_COOKIE_NAME, AUTH_SESSION_TTL_MS, type AuthStore } from "../auth.js";

export interface SessionOptions {
  authStore: AuthStore;
  secureCookieSetting: boolean | null;
}

export function requestSessionToken(request: FastifyRequest): string {
  const cookie = String(request.headers.cookie ?? "");
  for (const part of cookie.split(";")) {
    const [name, ...valueParts] = part.trim().split("=");
    if (name !== AUTH_COOKIE_NAME) continue;
    try {
      return decodeURIComponent(valueParts.join("="));
    } catch {
      return "";
    }
  }
  return "";
}

function secureCookieEnabled(request: FastifyRequest, setting: boolean | null): boolean {
  if (setting !== null) return setting;
  // Fastify only accepts the forwarded protocol from a configured proxy.
  return Boolean((request.socket as { encrypted?: boolean }).encrypted) || request.protocol === "https";
}

export function sessionCookie(
  request: FastifyRequest,
  token: string,
  secureCookieSetting: boolean | null,
  maxAgeSeconds = Math.floor(AUTH_SESSION_TTL_MS / 1000),
): string {
  const secure = secureCookieEnabled(request, secureCookieSetting) ? "; Secure" : "";
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

// Keep only the identity decision for this request. Audit and error handling
// must not re-check a cookie that logout or password rotation has invalidated.
const authenticated = new WeakSet<FastifyRequest>();

export function markAuthenticated(request: FastifyRequest): void {
  authenticated.add(request);
}

export function wasAuthenticated(request: FastifyRequest): boolean {
  return authenticated.has(request);
}

export async function requireAuthentication(
  request: FastifyRequest, reply: FastifyReply, options: SessionOptions,
): Promise<boolean> {
  if (await options.authStore.isAuthenticated(requestSessionToken(request))) {
    markAuthenticated(request);
    return true;
  }
  // FastifyReply is thenable. Returning it from an async guard would resolve
  // to undefined and callers could accidentally continue after sending a 401.
  // A request started before login can finish after the new cookie arrives.
  // Only explicit logout or revocation may clear a browser's session cookie.
  jsonReply(reply, 401, { error: "请先登录", code: "AUTH_REQUIRED" });
  return false;
}
