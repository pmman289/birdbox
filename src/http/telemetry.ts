import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentBroker } from "../agent-broker.js";
import type { StateDatabase } from "../database.js";
import { AuditWriter, MetricsRegistry } from "../observability.js";
import { requestPath } from "./request-policy.js";
import { wasAuthenticated } from "./request-session.js";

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

  app.addHook("onClose", () => audit.flush());
  // Record at serialization, not socket completion. A committed write still
  // needs a receipt when the client disconnects before reading the response.
  app.addHook("onSend", async (request, reply, payload) => {
    if (!isOperatorAction(request) || recorded.has(request)) return payload;
    recorded.add(request);
    audit.record({
      requestId: request.id,
      actor: wasAuthenticated(request) ? "admin" : "anonymous",
      method: request.method,
      path: requestPath(request),
      status: reply.statusCode,
      outcome: reply.statusCode >= 400 ? "error" : "success",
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
