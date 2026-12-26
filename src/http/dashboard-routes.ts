import { jsonReply, readSignal } from "./admin-json.js";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

import { fail } from "../errors.js";
import type { DashboardReadOptions } from "../dashboard-service.js";
import type { DashboardResponse, NodeHealthResponse } from "../../packages/contracts/src/api.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";

interface DashboardRoutesOptions extends SessionOptions {
  ping(): Promise<unknown>;
  isDeploymentLocked(): boolean;
  stopping?: () => boolean;
  recoveryState?: () => "idle" | "pending" | "failed";
  loadDashboard(nodeId: string | null, peerId: string | null, options?: DashboardReadOptions): Promise<DashboardResponse>;
  loadNodeHealth?(exclude: string | null, signal: AbortSignal): Promise<NodeHealthResponse>;
}

export const dashboardRoutes: FastifyPluginAsync<DashboardRoutesOptions> = async (app, options) => {
  app.get("/api/health", async (_request, reply) => {
    if (await options.ping() === false) return jsonReply(reply, 503, { status: "error" });
    return jsonReply(reply, 200, { status: "ok", deploymentLocked: options.isDeploymentLocked(), recovery: options.recoveryState?.() ?? "idle" });
  });

  // Health stays available to reconnecting Agents during journal recovery.
  const unavailable = () => options.stopping?.() || (options.recoveryState?.() ?? "idle") !== "idle";
  app.get("/api/ready", async (_request, reply) => {
    if (unavailable() || await options.ping() === false || unavailable()) {
      return jsonReply(reply, 503, { status: "unavailable" });
    }
    return jsonReply(reply, 200, { status: "ready" });
  });

  const loadHealth = options.loadNodeHealth;
  if (loadHealth) {
    app.get<{ Querystring: { exclude?: string } }>("/api/nodes/health", async (request, reply) => {
      if (!await requireAuthentication(request, reply, options)) return reply;
      const exclude = request.query.exclude ?? null;
      if (exclude !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(exclude)) fail(400, "节点标识不合法");
      return jsonReply(reply, 200, await loadHealth(exclude, readSignal(reply)));
    });
  }

  const dashboardHandler = async (
    request: FastifyRequest<{ Querystring: { nodeId?: string; peerId?: string; health?: string } }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    if (!await requireAuthentication(request, reply, options)) return reply;
    const nodeId = typeof request.query.nodeId === "string" && request.query.nodeId ? request.query.nodeId : null;
    const peerId = typeof request.query.peerId === "string" && request.query.peerId ? request.query.peerId : null;
    const health = request.query.health ?? "all";
    if (health !== "selected" && health !== "all") fail(400, "健康检查范围不合法");
    return jsonReply(reply, 200, await options.loadDashboard(nodeId, peerId, {
      selectedOnly: Boolean(loadHealth) && health === "selected", signal: readSignal(reply),
    }));
  };

  app.get<{ Querystring: { nodeId?: string; peerId?: string; health?: string } }>("/api/dashboard", dashboardHandler);
  app.get<{ Querystring: { nodeId?: string; peerId?: string; health?: string } }>("/api/session", dashboardHandler);
};
