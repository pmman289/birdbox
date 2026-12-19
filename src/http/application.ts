import type { WithNodeLock } from "../deployment-coordinator.js";
import { staticFiles } from "./static-files.js";

import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";

import type { ApiErrorResponse, ChangeEvent, DashboardResponse } from "../../packages/contracts/src/api.js";
import type { MutationService } from "../application-contracts.js";
import type { AuthStore } from "../auth.js";
import { fail, isPublicError, safeErrorMessage, type PublicError } from "../errors.js";
import type { InventoryStore } from "../store.js";
import { logger } from "../logger.js";
import { authRoutes } from "./auth-routes.js";
import { wasAuthenticated } from "./request-session.js";
import type { AgentBroker } from "../agent-broker.js";
import { MemoryDatabase, type StateDatabase } from "../database.js";
import { AuditWriter, MetricsRegistry } from "../observability.js";
import { agentRoutes } from "./agent-routes.js";
import { auditRoutes } from "./audit-routes.js";
import { dashboardRoutes } from "./dashboard-routes.js";
import { mutationRoutes } from "./mutation-routes.js";
import { sessionRuntimeRoutes } from "./session-runtime-routes.js";
import { inspectOspfRuntime } from "../bird.js";
import { jsonReply, readCancelled } from "./admin-json.js";

interface HttpApplicationOptions {
  publicDirectory: string;
  appVersion: string;
  authStore: AuthStore;
  setupToken?: string | null;
  store: InventoryStore;
  secureCookieSetting: boolean | null;
  ping(): Promise<unknown>;
  isDeploymentLocked(): boolean;
  recoveryState?: () => "idle" | "pending" | "failed";
  loadDashboard(nodeId: string | null, peerId: string | null): Promise<DashboardResponse>;
  withNodeOperationLock: WithNodeLock;
  mutationService: MutationService;
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
  agentBroker: AgentBroker;
  agentBinaryPath?: string;
  agentPublicUrl?: string;
  database?: StateDatabase;
  metricsToken?: string | null;
  trustProxy?: boolean | string;
  inspectOspfRuntime?: typeof inspectOspfRuntime;
  ospfRuntimeTimeoutMs?: number;
}

const SECURITY_HEADERS = Object.freeze({
  "content-security-policy": "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
});

function applySecurityHeaders(reply: FastifyReply): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
}

function assertSameOrigin(request: FastifyRequest): void {
  if (request.method === "GET" || request.method === "HEAD") return;
  const origin = request.headers.origin;
  if (!origin) return;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    // Fastify's request.hostname intentionally strips the port. Compare the
    // Origin with the raw Host header first so normal non-default dev ports
    // (and an HTTPS reverse proxy) are not rejected as cross-site requests.
    const requestHost = String(request.headers.host || request.hostname || "").toLowerCase();
    if (originHost !== requestHost) {
      fail(403, "请求来源不受信任");
    }
  } catch {
    fail(403, "请求来源不受信任");
  }
}

export async function createHttpApplication(options: HttpApplicationOptions) {
  const app = Fastify({
    bodyLimit: 128 * 1024,
    // Make the intended HTTP/1 server overload explicit. Without this flag,
    // Fastify's conditional typings can infer the HTTP/2 overload when the
    // trust-proxy compatibility value is supplied by the environment.
    http2: false,
    // Agent task polling may wait up to 30 seconds. Keep both timers above
    // that window so idle outbound agents are not disconnected by the server.
    // Deployments may legitimately take several minutes across multiple
    // nodes. Route-level timeouts and Agent task deadlines remain authoritative.
    requestTimeout: 0,
    connectionTimeout: 0,
    keepAliveTimeout: 5000,
    maxRequestsPerSocket: 0,
    logger: false,
    trustProxy: options.trustProxy ?? false,
  });

  app.server.maxHeadersCount = 100;
  const metrics = new MetricsRegistry();
  const auditDatabase = options.database ?? new MemoryDatabase();
  const audit = new AuditWriter(auditDatabase);
  app.addHook("onClose", () => audit.flush());
  const requestStartedAt = new WeakMap<FastifyRequest, number>();
  app.decorateRequest("loginReservation", null);
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    const source = typeof body === "string" ? body : body.toString("utf8");
    if (source === "") return done(null, {});
    try {
      return done(null, JSON.parse(source));
    } catch {
      const error = new Error("JSON 请求体必须是合法对象") as PublicError;
      error.status = 400;
      return done(error);
    }
  });
  app.addHook("onRequest", async (request, reply) => {
    requestStartedAt.set(request, Date.now());
    applySecurityHeaders(reply);
    if (request.url.startsWith("/api/")) assertSameOrigin(request);
  });
  app.addHook("onResponse", async (request, reply) => {
    const startedAt = requestStartedAt.get(request) ?? Date.now();
    const pathname = new URL(request.raw.url ?? "/", "http://localhost").pathname;
    // Route templates keep metric cardinality bounded even for resource IDs.
    const route = request.routeOptions?.url ?? "unknown";
    metrics.observeRequest(request.method, route, reply.statusCode, Date.now() - startedAt);
    // Keep high-volume Agent RPC traffic out of the human audit stream.
    const adminUpgrade = route === "/api/agent/upgrades/batch" || route === "/api/agent/nodes/:nodeId/upgrade";
    const auditableApiRequest = pathname.startsWith("/api/")
      && pathname !== "/api/ospf/render"
      && (!pathname.startsWith("/api/agent/") || adminUpgrade)
      && !["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (auditableApiRequest) {
      audit.record({
        requestId: request.id,
        actor: wasAuthenticated(request) ? "admin" : "anonymous",
        method: request.method,
        path: pathname,
        status: reply.statusCode,
        outcome: reply.statusCode >= 400 ? "error" : "success",
        remoteAddress: request.ip ?? request.socket.remoteAddress ?? null,
        userAgent: String(request.headers["user-agent"] ?? "") || null,
        detail: reply.statusCode >= 400 ? `HTTP ${reply.statusCode}` : null,
      });
    }
  });
  app.route({
    method: ["GET", "HEAD"],
    url: "/*",
    handler: staticFiles(options.publicDirectory, options.appVersion),
  });
  app.setErrorHandler(async (error, request, reply) => {
    if (readCancelled(reply)) return reply.hijack();
    const publicError = error as PublicError;
    const pathname = new URL(request.raw.url ?? "/", "http://localhost").pathname;
    const healthPath = pathname === "/api/health";
    if (publicError.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      publicError.status = 413;
      publicError.message = "请求体过大";
    } else if (
      publicError.code === "FST_ERR_CTP_INVALID_JSON_BODY"
      || publicError.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
    ) {
      publicError.status = 400;
      publicError.message = "JSON 请求体必须是合法对象";
    }
    const unexpected = !isPublicError(publicError);
    const authenticated = wasAuthenticated(request) && publicError.code !== "AUTH_REQUIRED" && !pathname.startsWith("/api/auth/");
    const message = safeErrorMessage(publicError);
    // Invalid drafts are normal during typing. Rendering is read-only and
    // must not fill the global change stream with every incomplete edit.
    if (authenticated && pathname !== "/api/ospf/render") options.addEvent("error", message);
    if (healthPath) return jsonReply(reply, 503, { status: "error" });
    if (unexpected || (publicError.status ?? publicError.statusCode ?? 500) >= 500) {
      logger.error("HTTP 请求处理失败", {
        requestId: request.id,
        method: request.method,
        path: pathname,
        status: publicError.status ?? publicError.statusCode ?? 500,
        error: message,
      });
    }
    const payload: ApiErrorResponse = { error: message };
    if (!unexpected && publicError.code) payload.code = publicError.code;
    if (authenticated && publicError.deployment) payload.deployment = publicError.deployment;
    if (authenticated) payload.events = options.getEvents();
    if (!reply.sent) {
      return jsonReply(reply, publicError.status ?? publicError.statusCode ?? 500, payload);
    }
    reply.raw.destroy();
  });

  await app.register(authRoutes, {
    authStore: options.authStore,
    setupToken: options.setupToken,
    secureCookieSetting: options.secureCookieSetting,
  });
  await app.register(agentRoutes, { broker: options.agentBroker, binaryPath: options.agentBinaryPath });
  await app.register(auditRoutes, { authStore: options.authStore, secureCookieSetting: options.secureCookieSetting, database: auditDatabase });
  await app.register(dashboardRoutes, {
    authStore: options.authStore,
    secureCookieSetting: options.secureCookieSetting,
    ping: options.ping,
    isDeploymentLocked: options.isDeploymentLocked,
    recoveryState: options.recoveryState,
    loadDashboard: options.loadDashboard,
  });
  await app.register(sessionRuntimeRoutes, {
    authStore: options.authStore,
    secureCookieSetting: options.secureCookieSetting,
    store: options.store,
    withNodeOperationLock: options.withNodeOperationLock,
    addEvent: options.addEvent,
    getEvents: options.getEvents,
    inspectOspfRuntime: options.inspectOspfRuntime,
    ospfRuntimeTimeoutMs: options.ospfRuntimeTimeoutMs,
  });
  await app.register(mutationRoutes, {
    authStore: options.authStore,
    secureCookieSetting: options.secureCookieSetting,
    service: options.mutationService,
    agentBroker: options.agentBroker,
    agentPublicUrl: options.agentPublicUrl,
    agentBinaryPath: options.agentBinaryPath,
    appVersion: options.appVersion,
  });

  app.get("/metrics", async (request, reply) => {
    const expected = options.metricsToken?.trim() || null;
    if (!expected && process.env.NODE_ENV === "production") {
      return reply.code(404).type("text/plain; charset=utf-8").send("metrics disabled\n");
    }
    if (expected) {
      const authorization = String(request.headers.authorization ?? "");
      if (authorization !== `Bearer ${expected}`) return reply.code(401).type("text/plain; version=0.0.4").send("unauthorized\n");
    }
    const agentStats = typeof options.agentBroker.stats === "function"
      ? options.agentBroker.stats()
      : { pending: 0, queued: 0, lateResults: 0, timeouts: 0, failures: 0, byMethod: {} };
    const taskLines = [
      "# HELP birdbox_agent_tasks_active Controller-side pending and queued Agent tasks.",
      "# TYPE birdbox_agent_tasks_active gauge",
      `birdbox_agent_tasks_active{state="pending"} ${agentStats.pending}`,
      `birdbox_agent_tasks_active{state="queued"} ${agentStats.queued}`,
      "# HELP birdbox_agent_task_events_total Agent task lifecycle events observed by the controller.",
      "# TYPE birdbox_agent_task_events_total counter",
      `birdbox_agent_task_events_total{event="timeout"} ${agentStats.timeouts}`,
      `birdbox_agent_task_events_total{event="failed"} ${agentStats.failures}`,
      `birdbox_agent_task_events_total{event="late_result"} ${agentStats.lateResults}`,
    ];
    return reply.type("text/plain; version=0.0.4").header("cache-control", "no-store").send(`${metrics.render()}${taskLines.join("\n")}\n`);
  });

  return app;
}
