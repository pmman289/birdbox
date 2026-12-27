import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AUDIT_OUTCOME_HEADER, type AuditAction, type AuditResult } from "../../packages/contracts/src/audit.js";
import { isBirdControl } from "../../packages/contracts/src/bird-operations.js";
import type { AgentBroker } from "../agent-broker.js";
import type { StateDatabase } from "../database.js";
import { optionalRecord } from "../errors.js";
import { AuditWriter, MetricsRegistry } from "../observability.js";
import { requestPath } from "./request-policy.js";
import { wasAuthenticated } from "./request-session.js";
import { auditContext } from "./audit-context.js";

interface TelemetryOptions {
  database: StateDatabase;
  agentBroker: AgentBroker;
  metricsToken?: string | null;
  production?: boolean;
  recoveryState?: () => "idle" | "pending" | "failed";
}

function isOperatorAction(request: FastifyRequest): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return false;
  const path = requestPath(request);
  if (!path.startsWith("/api/") || path === "/api/ospf/render") return false;
  if (!path.startsWith("/api/agent/")) return true;
  const route = request.routeOptions.url;
  return route === "/api/agent/upgrades/batch" || route === "/api/agent/nodes/:nodeId/upgrade";
}

/** Only project known choices on routes where the URL alone is ambiguous. */
function auditAction(request: FastifyRequest): AuditAction | undefined {
  // Failed JSON parsing can leave no body. Don't infer a default write mode.
  if (request.method !== "DELETE" && (!request.body || typeof request.body !== "object" || Array.isArray(request.body))) return;
  const body = optionalRecord(request.body);
  switch (request.routeOptions.url) {
    case "/api/bird/history/label":
      return body.label === null ? "bird_unpin" : "bird_save";
    case "/api/bird/history/restore":
    case "/api/bird/history/restore/preview":
      return "bird_restore";
    case "/api/nodes/:nodeId/bird/config":
    case "/api/nodes/:nodeId/bird/config/preview":
      if (body.action === "repair") return "bird_repair";
      return body.action === "resync" ? "bird_resync" : body.action === "edit" ? "bird_edit" : undefined;
    case "/api/nodes/:nodeId/bird/control":
    case "/api/nodes/:nodeId/bird/control/preview":
      return isBirdControl(body.op) ? body.op : undefined;
    case "/api/nodes/setup-script":
      return body.rotateCredential === true && (body.transport === "agent" || body.transport === undefined)
        ? "rotate_credential" : "setup_script";
    case "/api/ospf":
    case "/api/ospf/:domainId":
      if (request.method === "POST" || request.method === "PUT") return body.mode === "draft" ? "save_ospf_draft" : "apply_ospf";
      break;
    case "/api/source-policies/preview":
      if (body.mode === "plan") return "source_policy_plan";
      break;
    case "/api/nodes/:nodeId":
      if (request.method === "DELETE" && optionalRecord(request.query).force === "true") return "force_delete_node";
      if (request.method === "PUT" && body.resync === true) return "resync_node";
      break;
    case "/api/sessions/:sessionId/control": {
      const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
      if (action === "enable" || action === "disable") return action === "enable" ? "enable_session" : "disable_session";
    }
  }
}

/** Inspect only the controller's typed envelope. Agent results can contain
 * their own code fields and must not impersonate a controller commit. */
function auditResult(route: string | undefined, status: number, payload: unknown): AuditResult | undefined {
  if (status === 202 && (route === "/api/agent/upgrades/batch" || route === "/api/agent/nodes/:nodeId/upgrade")) return "accepted";
  if (!route || route.startsWith("/api/agent/")) return;
  const response = optionalRecord(payload);
  if (route === "/api/nodes/:nodeId/bird/control") {
    if (response.outcome === "accepted") return "bird_accepted";
    if (response.outcome === "unverified" || response.code === "BIRD_ACK_MISSING" || response.code === "BIRD_TIMEOUT") return "bird_unverified";
  }
  if (response.valid === false && (route.endsWith("/preview") || route === "/api/sessions/apply")) return "preflight_failed";
  if (status < 400) return;
  if (response.code === "DEPLOYMENT_CLEANUP_PENDING") return "cleanup_pending";
  if (response.code === "COMMIT_OUTCOME_UNKNOWN" || response.code === "AUTH_COMMIT_OUTCOME_UNKNOWN") return "commit_unknown";
  const rollback = optionalRecord(optionalRecord(response.deployment).rollback);
  if (rollback.attempted === true && typeof rollback.succeeded === "boolean") {
    return rollback.succeeded ? "rolled_back" : "rollback_pending";
  }
}

function operationalMetrics(options: TelemetryOptions, audit: AuditWriter): string {
  const stats = options.agentBroker.stats?.();
  const { pending, failed, dropped } = audit.stats();
  return [
    "# HELP birdbox_agent_tasks_active Controller-side pending and queued Agent tasks.",
    "# TYPE birdbox_agent_tasks_active gauge",
    `birdbox_agent_tasks_active{state="pending"} ${stats?.pending ?? 0}`,
    `birdbox_agent_tasks_active{state="queued"} ${stats?.queued ?? 0}`,
    `birdbox_agent_tasks_active{state="awaiting_confirmation"} ${stats?.awaitingConfirmation ?? 0}`,
    "# TYPE birdbox_agent_queue_bytes gauge",
    "birdbox_agent_queue_bytes " + (stats?.pendingBytes ?? 0),
    "# TYPE birdbox_agent_waiting_polls gauge",
    "birdbox_agent_waiting_polls " + (stats?.waitingPolls ?? 0),
    "# HELP birdbox_agent_task_events_total Agent task lifecycle events observed by the controller.",
    "# TYPE birdbox_agent_task_events_total counter",
    `birdbox_agent_task_events_total{event="timeout"} ${stats?.timeouts ?? 0}`,
    `birdbox_agent_task_events_total{event="failed"} ${stats?.failures ?? 0}`,
    `birdbox_agent_task_events_total{event="late_result"} ${stats?.lateResults ?? 0}`,
    `birdbox_agent_task_events_total{event="redelivery"} ${stats?.redeliveries ?? 0}`,
    "# TYPE birdbox_audit_pending gauge",
    "birdbox_audit_pending " + pending,
    "# TYPE birdbox_audit_errors_total counter",
    `birdbox_audit_errors_total{cause="storage"} ${failed}`,
    `birdbox_audit_errors_total{cause="overload"} ${dropped}`,
    "# TYPE birdbox_recovery_active gauge",
    "birdbox_recovery_active " + Number((options.recoveryState?.() ?? "idle") !== "idle"),
    "",
  ].join("\n");
}

export function installTelemetry(app: FastifyInstance, options: TelemetryOptions): void {
  const metrics = new MetricsRegistry();
  const audit = new AuditWriter(options.database);
  const token = options.metricsToken?.trim();
  const production = options.production ?? process.env.NODE_ENV === "production";
  const expected = token ? Buffer.from("Bearer " + token) : null;
  const recorded = new WeakSet<FastifyRequest>();
  const results = new WeakMap<FastifyRequest, AuditResult>();
  const contexts = new WeakMap<FastifyRequest, ReturnType<typeof auditContext>>();

  app.addHook("onClose", () => audit.flush());
  // A preview can span several megabytes. Retain only bounded metadata before
  // serialization and use the final HTTP status in onSend, including errors.
  app.addHook("preSerialization", async (request, reply, payload) => {
    if (isOperatorAction(request)) {
      if (wasAuthenticated(request)) contexts.set(request, auditContext(request, payload));
      const result = auditResult(request.routeOptions.url, reply.statusCode, payload);
      if (result) results.set(request, result);
      else results.delete(request);
    }
    return payload;
  });
  // Record at serialization, not socket completion. A committed write still
  // needs a receipt when the client disconnects before reading the response.
  app.addHook("onSend", async (request, reply, payload) => {
    if (!isOperatorAction(request) || recorded.has(request)) return payload;
    recorded.add(request);
    const result = results.get(request);
    const outcome = reply.statusCode >= 400 || result === "preflight_failed" || result === "bird_unverified" ? "error" : "success";
    const authenticated = wasAuthenticated(request);
    reply.header(AUDIT_OUTCOME_HEADER, outcome);
    audit.record({
      requestId: request.id,
      actor: authenticated ? "admin" : "anonymous",
      method: request.method,
      path: requestPath(request),
      status: reply.statusCode,
      outcome,
      action: authenticated ? auditAction(request) : undefined,
      ...(authenticated ? contexts.get(request) : undefined),
      result,
      remoteAddress: request.ip ?? request.socket.remoteAddress ?? null,
      userAgent: request.headers["user-agent"] || null,
      detail: reply.statusCode >= 400 ? "HTTP " + reply.statusCode : null,
    });
    return payload;
  });
  app.addHook("onResponse", async (request, reply) => {
    metrics.observeRequest(request.method, request.routeOptions.url ?? "unknown", reply.statusCode, reply.elapsedTime);
  });

  app.get("/metrics", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!expected && production) return reply.code(404).type("text/plain; charset=utf-8").send("metrics disabled\n");
    reply.type("text/plain; version=0.0.4; charset=utf-8");
    if (expected) {
      const supplied = Buffer.from(request.headers.authorization ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return reply.header("www-authenticate", "Bearer").code(401).send("unauthorized\n");
      }
    }
    return reply.send(metrics.render() + operationalMetrics(options, audit));
  });
}
