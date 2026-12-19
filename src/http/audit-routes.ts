import { jsonReply } from "./admin-json.js";
import type { FastifyPluginAsync } from "fastify";

import type { StateDatabase } from "../database.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";

interface AuditRoutesOptions extends SessionOptions {
  database: StateDatabase;
}

export const auditRoutes: FastifyPluginAsync<AuditRoutesOptions> = async (app, options) => {
  app.get<{ Querystring: { limit?: string } }>("/api/audit/events", async (request, reply) => {
    if (!await requireAuthentication(request, reply, options)) return reply;
    const rawLimit = request.query.limit;
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      return jsonReply(reply, 400, { error: "limit 必须是 1 到 1000 之间的整数", code: "INVALID_LIMIT" });
    }
    return jsonReply(reply, 200, { events: await options.database.listAuditEvents(limit) });
  });
};

