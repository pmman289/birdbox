import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthStatusResponse } from "../packages/contracts/src/auth.js";
import { isPasswordRecord, type PasswordRecord } from "./auth-password.js";

export interface SessionContext {
  address?: unknown;
  userAgent?: unknown;
}

interface StoredSession {
  id: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  address: string;
  userAgent: string;
}

interface AuthStateBase {
  version: 2;
  username: "admin";
  sessions: StoredSession[];
}

interface UnconfiguredAuthState extends AuthStateBase {
  configured: false;
  password: null;
}

export interface ConfiguredAuthState extends AuthStateBase {
  configured: true;
  password: PasswordRecord;
}

export type AuthState = UnconfiguredAuthState | ConfiguredAuthState;

export type AuthStatus = AuthStatusResponse;

export function authStatus(configured: boolean, authenticated: boolean): AuthStatus {
  return { configured, authenticated, username: "admin", singleSession: false };
}

export interface ListedAuthSession {
  id: string;
  address: string;
  userAgent: string;
  createdAt: number;
  expiresAt: number;
  current: boolean;
}

export const AUTH_COOKIE_NAME = "birdbox_session";
export const AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export const AUTH_STATE_VERSION = 2;
const SESSION_ID_BYTES = 16;
export const MAX_ACTIVE_SESSIONS = 64;
const MAX_STORED_SESSIONS = 128;
const MAX_SESSION_ADDRESS_LENGTH = 128;
const MAX_SESSION_USER_AGENT_LENGTH = 512;

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function safeHexEqual(left: string, right: string): boolean {
  // Both values already passed fixed-length digest validation.
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function normalizeSessionText(value: unknown, maximumLength: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maximumLength);
}

function normalizeSessionContext(value: SessionContext = {}): { address: string; userAgent: string } {
  return {
    address: normalizeSessionText(value.address, MAX_SESSION_ADDRESS_LENGTH),
    userAgent: normalizeSessionText(value.userAgent, MAX_SESSION_USER_AGENT_LENGTH),
  };
}

export function createSession(ttlMs: number, context: SessionContext): { token: string; record: StoredSession } {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  return {
    token,
    record: {
      id: randomBytes(SESSION_ID_BYTES).toString("base64url"),
      tokenHash: tokenHash(token),
      createdAt: now,
      expiresAt: now + ttlMs,
      ...normalizeSessionContext(context),
    },
  };
}

function normalizeStoredSession(value: unknown, { legacy = false }: { legacy?: boolean } = {}): StoredSession {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : null;
  const timestamp = (raw: unknown) => {
    const value = legacy && typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : NaN;
  };
  const createdAt = timestamp(input?.createdAt);
  const expiresAt = timestamp(input?.expiresAt);
  const valid = input
    && typeof input.tokenHash === "string"
    && /^[a-f0-9]{64}$/i.test(input.tokenHash)
    && Number.isFinite(createdAt)
    && Number.isFinite(expiresAt)
    && createdAt <= expiresAt
    && (legacy || (typeof input.id === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(input.id)))
    && (legacy || (typeof input.address === "string" && input.address.length <= MAX_SESSION_ADDRESS_LENGTH))
    && (legacy || (typeof input.userAgent === "string" && input.userAgent.length <= MAX_SESSION_USER_AGENT_LENGTH));
  if (!valid) throw new Error("Birdbox 认证状态中的会话格式无效");
  const tokenHashValue = input.tokenHash as string;
  return {
    id: legacy ? `legacy_${tokenHashValue.slice(0, 24)}` : input.id as string,
    tokenHash: tokenHashValue.toLowerCase(),
    createdAt,
    expiresAt,
    ...normalizeSessionContext(legacy ? {} : input),
  };
}

export function emptyAuthState(): AuthState {
  return { version: AUTH_STATE_VERSION, configured: false, username: "admin", password: null, sessions: [] };
}

export function validateStoredState(value: unknown): AuthState {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if ((input?.version === 1 || input?.version === AUTH_STATE_VERSION) && input.configured === false) {
    // A corrupted configured record cannot silently reopen first-user setup.
    if (input.password != null || input.session != null
      || (input.sessions !== undefined && (!Array.isArray(input.sessions) || input.sessions.length > 0))
      || (input.username !== undefined && input.username !== "admin")) {
      throw new Error("Birdbox 未配置的认证状态中存在账号或会话数据，请从备份恢复");
    }
    return emptyAuthState();
  }
  if (!input
    || (input.configured !== true && !(input.version === 1 && input.configured === undefined))
    || (input.version !== 1 && input.version !== AUTH_STATE_VERSION)
    || input.username !== "admin"
    || !isPasswordRecord(input.password)) {
    throw new Error("Birdbox 认证状态格式无效，请从备份恢复");
  }
  let sessions: StoredSession[];
  if (input.version === 1) {
    sessions = input.session === null ? [] : [normalizeStoredSession(input.session, { legacy: true })];
  } else {
    if (!Array.isArray(input.sessions) || input.sessions.length > MAX_STORED_SESSIONS) {
      throw new Error("Birdbox 认证状态中的会话集合无效");
    }
    sessions = input.sessions.map((session) => normalizeStoredSession(session));
  }
  if (new Set(sessions.map((session) => session.id)).size !== sessions.length
    || new Set(sessions.map((session) => session.tokenHash)).size !== sessions.length) {
    throw new Error("Birdbox 认证状态中存在重复会话");
  }
  return {
    version: AUTH_STATE_VERSION,
    configured: true,
    username: "admin",
    password: input.password,
    sessions,
  };
}

export function activeSessions(state: AuthState, now = Date.now()): StoredSession[] {
  return state.sessions.filter((session) => session.expiresAt > now);
}

export function sessionForToken(state: AuthState | null | undefined, token: unknown, now = Date.now()): StoredSession | null {
  if (!state?.configured || typeof token !== "string" || !token || token.length > 1024) return null;
  const hash = tokenHash(token);
  return state.sessions.find(session => session.expiresAt > now && safeHexEqual(hash, session.tokenHash)) ?? null;
}
