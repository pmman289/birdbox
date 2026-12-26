import type { FastifyPluginAsync } from "fastify";

import { parseAuditPageQuery } from "../../packages/contracts/src/audit.js";
import type { StateDatabase } from "../database.js";
import { jsonReply } from "./admin-json.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";

interface AuditRoutesOptions extends SessionOptions {
  database: StateDatabase;
}

export const auditRoutes: FastifyPluginAsync<AuditRoutesOptions> = async (app, options) => {
  app.addHook("onRequest", async (request, reply) => {
    if (!await requireAuthentication(request, reply, options)) return reply;
  });

  // Preserve the original wire format, including numeric IDs, for existing clients.
  app.get<{ Querystring: { limit?: string } }>("/api/audit/events", async (request, reply) => {
    const raw = request.query.limit ?? "100";
    if (typeof raw !== "string" || !/^[1-9]\d{0,3}$/.test(raw) || Number(raw) > 1000) {
      return jsonReply(reply, 400, { error: "limit 必须是 1 到 1000 之间的整数", code: "INVALID_LIMIT" });
    }
    return jsonReply(reply, 200, { events: await options.database.listAuditEvents(Number(raw)) });
  });

  app.get("/api/audit/page", async (request, reply) => {
    const query = parseAuditPageQuery(request.query);
    if (!query) {
      return jsonReply(reply, 400, { error: "审计查询条件或分页游标不合法", code: "INVALID_AUDIT_QUERY" });
    }
    return jsonReply(reply, 200, await options.database.listAuditPage(query));
  });
};
