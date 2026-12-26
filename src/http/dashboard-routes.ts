import { jsonReply } from "./admin-json.js";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";

import type { DashboardResponse } from "../../packages/contracts/src/api.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";

interface DashboardRoutesOptions extends SessionOptions {
  ping(): Promise<unknown>;
  isDeploymentLocked(): boolean;
  stopping?: () => boolean;
  recoveryState?: () => "idle" | "pending" | "failed";
  loadDashboard(nodeId: string | null, peerId: string | null): Promise<DashboardResponse>;
}

export const dashboardRoutes: FastifyPluginAsync<DashboardRoutesOptions> = async (app, options) => {
  app.get("/api/health", async (_request, reply) => {
    if (await options.ping() === false) return jsonReply(reply, 503, { status: "error" });
    return jsonReply(reply, 200, { status: "ok", deploymentLocked: options.isDeploymentLocked(), recovery: options.recoveryState?.() ?? "idle" });
  });

  // Health stays available to reconnecting Agents during journal recovery.
  app.get("/api/ready", async (_request, reply) => {
    const recovering = (options.recoveryState?.() ?? "idle") !== "idle";
    if (options.stopping?.() || recovering || await options.ping() === false) {
      return jsonReply(reply, 503, { status: "unavailable" });
    }
    return jsonReply(reply, 200, { status: "ready" });
  });

  const dashboardHandler = async (
    request: FastifyRequest<{ Querystring: { nodeId?: string; peerId?: string } }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    if (!await requireAuthentication(request, reply, options)) return reply;
    const nodeId = typeof request.query.nodeId === "string" && request.query.nodeId ? request.query.nodeId : null;
    const peerId = typeof request.query.peerId === "string" && request.query.peerId ? request.query.peerId : null;
    return jsonReply(reply, 200, await options.loadDashboard(nodeId, peerId));
  };

  app.get<{ Querystring: { nodeId?: string; peerId?: string } }>("/api/dashboard", dashboardHandler);
  app.get<{ Querystring: { nodeId?: string; peerId?: string } }>("/api/session", dashboardHandler);
};
