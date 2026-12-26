import { isDeepStrictEqual } from "node:util";
import { normalizePassword, needsPasswordUpgrade, PasswordService } from "./auth-password.js";
import { AuthRepository, type AuthOptions } from "./auth-repository.js";
import {
  AUTH_SESSION_TTL_MS, AUTH_STATE_VERSION, MAX_ACTIVE_SESSIONS, activeSessions, createSession, sessionForToken,
  type AuthStatus, type ConfiguredAuthState, type ListedAuthSession, type SessionContext,
} from "./auth-state.js";
import { codedError as authError } from "./errors.js";
import { logger } from "./logger.js";

export { AUTH_COOKIE_NAME, AUTH_SESSION_TTL_MS, type AuthStatus, type ListedAuthSession } from "./auth-state.js";

export class AuthStore {
  readonly #repository: AuthRepository;
  readonly #passwords = new PasswordService();
  readonly #ttl: number;

  constructor(options: AuthOptions) {
    this.#repository = new AuthRepository(options);
    this.#ttl = options.sessionTtlMs ?? AUTH_SESSION_TTL_MS;
    if (!Number.isSafeInteger(this.#ttl) || this.#ttl < 1 || !Number.isSafeInteger(Date.now() + this.#ttl)) {
      throw new RangeError("会话有效期必须为有效的正整数毫秒数");
    }
  }

  initialize(): Promise<void> {
    return this.#repository.initialize();
  }

  async isConfigured(): Promise<boolean> {
    return (await this.#repository.read()).configured;
  }

  async isAuthenticated(token: string): Promise<boolean> {
    return Boolean(sessionForToken(await this.#repository.read(), token));
  }

  async status(token: string): Promise<AuthStatus> {
    const state = await this.#repository.read();
    return {
      configured: state.configured,
      authenticated: Boolean(sessionForToken(state, token)),
      username: "admin",
      singleSession: false,
    };
  }

  async setup(passwordInput: unknown, confirmation: unknown, context: SessionContext = {}): Promise<string> {
    const observed = await this.#repository.read();
    if (observed.configured) throw authError(409, "AUTH_ALREADY_CONFIGURED", "管理密码已经设置");
    const password = normalizePassword(passwordInput, confirmation);
    const passwordRecord = await this.#passwords.create(password);
    const session = createSession(this.#ttl, context);
    const operation = await this.#repository.update<string>(current => {
      if (current.configured) throw authError(409, "AUTH_ALREADY_CONFIGURED", "管理密码已经设置");
      const state: ConfiguredAuthState = {
        version: AUTH_STATE_VERSION,
        configured: true,
        username: "admin",
        password: passwordRecord,
        sessions: [session.record],
      };
      return { value: state, result: session.token };
    });
    if (!operation) throw new Error("Birdbox 认证会话创建失败");
    logger.info("已完成管理员首次设置", { address: String(context.address ?? "") });
    return operation;
  }

  async login(password: unknown, context: SessionContext = {}): Promise<string | null> {
    const passwordValue = typeof password === "string" ? password : "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const observed = await this.#repository.read();
      if (!observed.configured) throw authError(409, "AUTH_SETUP_REQUIRED", "请先设置管理密码");
      if (!await this.#passwords.verify(passwordValue, observed.password)) {
        logger.warn("管理员登录失败", { address: String(context.address ?? "") });
        return null;
      }
      const session = createSession(this.#ttl, context);
      const passwordRecord = needsPasswordUpgrade(observed.password)
        ? await this.#passwords.create(passwordValue)
        : observed.password;
      const operation = await this.#repository.update<string | null>(current => {
        if (!current.configured) throw authError(409, "AUTH_SETUP_REQUIRED", "请先设置管理密码");
        if (!isDeepStrictEqual(current.password, observed.password)) return { result: null };
        const sessions = activeSessions(current);
        if (sessions.length >= MAX_ACTIVE_SESSIONS) {
          throw authError(409, "AUTH_SESSION_LIMIT", "有效登录会话过多，请先在已登录设备中注销旧会话");
        }
        return { value: { ...current, password: passwordRecord, sessions: [...sessions, session.record] }, result: session.token };
      });
      if (operation) {
        logger.info("管理员登录成功", { address: String(context.address ?? "") });
        return operation;
      }
    }
    return null;
  }

  async changePassword(
    token: string,
    currentPassword: unknown,
    passwordInput: unknown,
    confirmation: unknown,
    context: SessionContext = {},
  ): Promise<string> {
    const observed = await this.#repository.read();
    if (!observed.configured || !sessionForToken(observed, token)) throw authError(401, "AUTH_REQUIRED", "登录状态已失效");
    if (!await this.#passwords.verify(currentPassword, observed.password)) {
      throw authError(403, "CURRENT_PASSWORD_INVALID", "当前密码不正确");
    }
    const password = normalizePassword(passwordInput, confirmation);
    const passwordRecord = await this.#passwords.create(password);
    const session = createSession(this.#ttl, context);
    const operation = await this.#repository.update<string>(current => {
      if (!current.configured || !sessionForToken(current, token)) throw authError(401, "AUTH_REQUIRED", "登录状态已失效");
      if (!isDeepStrictEqual(current.password, observed.password)) {
        throw authError(409, "AUTH_STATE_CHANGED", "认证状态已变化，请重新登录后再试");
      }
      const state: ConfiguredAuthState = {
        ...current,
        password: passwordRecord,
        sessions: [session.record],
      };
      return { value: state, result: session.token };
    });
    if (!operation) throw new Error("Birdbox 认证会话创建失败");
    logger.info("管理员密码已更新", { address: String(context.address ?? "") });
    return operation;
  }

  async logout(token: string): Promise<boolean> {
    const operation = await this.#repository.update<boolean>(current => {
      const session = sessionForToken(current, token);
      if (!session) return { result: false };
      return {
        value: { ...current, sessions: activeSessions(current).filter((item) => item.id !== session.id) },
        result: true,
      };
    });
    const loggedOut = operation ?? false;
    if (loggedOut) logger.info("管理员已退出登录");
    return loggedOut;
  }

  async listSessions(token: string): Promise<ListedAuthSession[]> {
    const state = await this.#repository.read();
    const current = sessionForToken(state, token);
    if (!current) throw authError(401, "AUTH_REQUIRED", "登录状态已失效");
    return activeSessions(state)
      .sort((left, right) => right.createdAt - left.createdAt)
      .map((session) => ({
        id: session.id,
        address: session.address,
        userAgent: session.userAgent,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        current: session.id === current.id,
      }));
  }

  async revokeSession(token: string, sessionId: string): Promise<{ current: boolean }> {
    const operation = await this.#repository.update<{ current: boolean }>(current => {
      const caller = sessionForToken(current, token);
      if (!caller) throw authError(401, "AUTH_REQUIRED", "登录状态已失效");
      const sessions = activeSessions(current);
      const target = sessions.find((session) => session.id === sessionId);
      if (!target) throw authError(404, "AUTH_SESSION_NOT_FOUND", "登录会话不存在或已经失效");
      return {
        value: { ...current, sessions: sessions.filter((session) => session.id !== target.id) },
        result: { current: target.id === caller.id },
      };
    });
    if (!operation) throw new Error("登录会话注销结果缺失");
    logger.info("已注销管理员登录会话", { sessionId, current: operation.current });
    return operation;
  }

  async revokeOtherSessions(token: string): Promise<number> {
    const operation = await this.#repository.update<number>(current => {
      const caller = sessionForToken(current, token);
      if (!caller) throw authError(401, "AUTH_REQUIRED", "登录状态已失效");
      const sessions = activeSessions(current);
      return sessions.length === 1 ? { result: 0 } : { value: { ...current, sessions: [caller] }, result: sessions.length - 1 };
    });
    const revoked = operation ?? 0;
    logger.info("已注销其它管理员会话", { count: revoked });
    return revoked;
  }
}
