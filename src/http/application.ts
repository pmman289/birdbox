import type { WithNodeLock } from "../deployment-coordinator.js";
import { staticFiles } from "./static-files.js";

import { randomUUID } from "node:crypto";
import Fastify from "fastify";

import type { DashboardReadOptions } from "../dashboard-service.js";
import type { ChangeEvent, DashboardResponse, NodeHealthResponse } from "../../packages/contracts/src/api.js";
import type { MutationService } from "../application-contracts.js";
import type { AuthStore } from "../auth.js";
import type { InventoryStore } from "../store.js";
import { authRoutes } from "./auth-routes.js";
import type { AgentBroker } from "../agent-broker.js";
import { MemoryDatabase, type StateDatabase } from "../database.js";
import { agentRoutes } from "./agent-routes.js";
import { auditRoutes } from "./audit-routes.js";
import { RetirementHistory } from "../retirement-history.js";
import { dashboardRoutes } from "./dashboard-routes.js";
import { mutationRoutes } from "./mutation-routes.js";
import { sessionRuntimeRoutes } from "./session-runtime-routes.js";
import { inspectOspfRuntime } from "../bird.js";
import { jsonReply } from "./admin-json.js";
import { installRequestPolicy } from "./request-policy.js";
import { installErrorHandler } from "./error-handler.js";
import { installTelemetry } from "./telemetry.js";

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
  loadDashboard(nodeId: string | null, peerId: string | null, options?: DashboardReadOptions): Promise<DashboardResponse>;
  loadNodeHealth?(exclude: string | null, signal: AbortSignal): Promise<NodeHealthResponse>;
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
  production?: boolean;
  stopping?: () => boolean;
  inspectOspfRuntime?: typeof inspectOspfRuntime;
  ospfRuntimeTimeoutMs?: number;
}

export async function createHttpApplication(options: HttpApplicationOptions) {
  const app = Fastify({
    bodyLimit: 128 * 1024,
    http2: false,
    // Bound receipt of the HTTP message. A completed request can still wait
    // for a multi-node deployment or an Agent poll without a socket timeout.
    requestTimeout: 120_000,
    connectionTimeout: 0,
    keepAliveTimeout: 5000,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    logger: false,
    trustProxy: options.trustProxy ?? false,
  });

  app.server.maxHeadersCount = 100;
  app.server.headersTimeout = 30_000;
  const auditDatabase = options.database ?? new MemoryDatabase();
  installRequestPolicy(app);
  installErrorHandler(app, options);
  installTelemetry(app, { ...options, database: auditDatabase });

  const assets = staticFiles(options.publicDirectory, options.appVersion);
  app.route({
    method: ["GET", "HEAD"], url: "/*",
    handler: (request, reply) => request.url.startsWith("/api/")
      ? jsonReply(reply, 404, { code: "NOT_FOUND", error: "接口不存在" })
      : assets(request, reply),
  });

  await app.register(authRoutes, {
    authStore: options.authStore,
    setupToken: options.setupToken,
    secureCookieSetting: options.secureCookieSetting,
  });
  await app.register(agentRoutes, { broker: options.agentBroker, binaryPath: options.agentBinaryPath });
  await app.register(auditRoutes, {
    authStore: options.authStore, secureCookieSetting: options.secureCookieSetting,
    database: auditDatabase, retirements: options.store?.retirements ?? new RetirementHistory(auditDatabase, "inventory"),
  });
  await app.register(dashboardRoutes, {
    authStore: options.authStore,
    secureCookieSetting: options.secureCookieSetting,
    ping: options.ping,
    isDeploymentLocked: options.isDeploymentLocked,
    recoveryState: options.recoveryState,
    stopping: options.stopping,
    loadDashboard: options.loadDashboard,
    loadNodeHealth: options.loadNodeHealth,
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

  return app;
}
