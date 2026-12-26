import type { FastifyInstance } from "fastify";
import type { ApiErrorResponse, ChangeEvent } from "../../packages/contracts/src/api.js";
import { isPublicError, safeErrorMessage, type PublicError } from "../errors.js";
import { logger } from "../logger.js";
import { jsonReply, readCancelled } from "./admin-json.js";
import { requestPath } from "./request-policy.js";
import { wasAuthenticated } from "./request-session.js";

interface ErrorContext {
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
}

function publicFailure(error: PublicError): PublicError {
  switch (error.code) {
    case "FST_ERR_CTP_BODY_TOO_LARGE":
      return Object.assign(new Error("请求体过大"), { status: 413, code: error.code });
    case "FST_ERR_CTP_INVALID_JSON_BODY":
    case "FST_ERR_CTP_EMPTY_JSON_BODY":
      return Object.assign(new Error("JSON 请求体必须是合法对象"), { status: 400, code: "INVALID_JSON_BODY" });
    case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
      return Object.assign(new Error("不支持的请求类型"), { status: 415, code: error.code });
    default:
      return error;
  }
}

export function installErrorHandler(app: FastifyInstance, context: ErrorContext): void {
  app.setErrorHandler(async (error, request, reply) => {
    if (readCancelled(reply)) return reply.hijack();
    const failure = publicFailure(error as PublicError);
    const path = requestPath(request);
    const status = isPublicError(failure) ? (failure.status ?? failure.statusCode)! : 500;
    const message = safeErrorMessage(failure);
    const authenticated = wasAuthenticated(request)
      && failure.code !== "AUTH_REQUIRED" && !path.startsWith("/api/auth/");
    if (status >= 500) {
      logger.error("HTTP 请求处理失败", {
        requestId: request.id, method: request.method, path: request.routeOptions.url ?? "unknown",
        status, error: message, code: failure.code,
      });
    }
    if (reply.sent) return reply.raw.destroy();
    if (path === "/api/health" || path === "/api/ready") return jsonReply(reply, 503, { status: "error" });
    const payload: ApiErrorResponse = { error: message };
    if (isPublicError(failure) && failure.code) payload.code = failure.code;
    if (authenticated) {
      if (failure.deployment) payload.deployment = failure.deployment;
      // A partial, still-edited draft must not flood the shared change feed.
      if (path !== "/api/ospf/render") context.addEvent("error", message);
      payload.events = context.getEvents();
    }
    return jsonReply(reply, status, payload);
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith("/api/")) return jsonReply(reply, 404, { error: "接口不存在", code: "NOT_FOUND" });
    return reply.code(404).send();
  });
}
