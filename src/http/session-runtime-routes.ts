import type { FastifyPluginAsync } from "fastify";
import type { ChangeEvent, ProtocolDetailsResponse, RouteDetailsResponse } from "../../packages/contracts/src/api.js";
import type { WithNodeLock } from "../deployment-coordinator.js";
import { BirdOperationService } from "../bird-operation-service.js";
import type { InventoryStore } from "../store.js";
import { fail } from "../errors.js";
import { findNode } from "../inventory-domain.js";
import { inspectProtocolDetails, inspectProtocolRoutes, setProtocolState, type inspectOspfRuntime } from "../bird.js";
import { RUNTIME_READ_TIMEOUT_MS } from "../runtime-query.js";
import { jsonBody, jsonReply, readSignal, validId } from "./admin-json.js";
import { nodeRuntimeRoutes } from "./node-runtime-routes.js";
import { protocolRuntimeRoutes } from "./protocol-runtime-routes.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";

function pageNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  return typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
}

interface SessionRuntimeRoutesOptions extends SessionOptions {
  store: InventoryStore;
  withNodeOperationLock: WithNodeLock;
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
  /** Injectable for bounded runtime checks and route-level fault tests. */
  inspectOspfRuntime?: typeof inspectOspfRuntime;
  ospfRuntimeTimeoutMs?: number;
  protocolTimeoutMs?: number;
}

export const sessionRuntimeRoutes: FastifyPluginAsync<SessionRuntimeRoutesOptions> = async (app, options) => {
  app.addHook("onRequest", async (request, reply) => {
    if (!(await requireAuthentication(request, reply, options))) return reply;
  });

  await app.register(nodeRuntimeRoutes, options);
  await app.register(protocolRuntimeRoutes, options);

  const bird = new BirdOperationService(options);
  type NodeRequest = { Params: { nodeId: string } };
  app.get<NodeRequest>("/api/nodes/:nodeId/bird/files", async (request, reply) =>
    jsonReply(reply, 200, await bird.files(validId(request.params.nodeId), readSignal(reply))));
  app.get<NodeRequest & { Querystring: Record<string, unknown> }>("/api/nodes/:nodeId/bird/query", async (request, reply) =>
    jsonReply(reply, 200, await bird.query(validId(request.params.nodeId), request.query, readSignal(reply))));
  app.post<NodeRequest>("/api/nodes/:nodeId/bird/control/preview", async (request, reply) =>
    jsonReply(reply, 200, await bird.preview(validId(request.params.nodeId), jsonBody(request), readSignal(reply))));
  app.post<NodeRequest>("/api/nodes/:nodeId/bird/control", async (request, reply) =>
    jsonReply(reply, 200, await bird.apply(validId(request.params.nodeId), jsonBody(request))));

  app.get<{
    Params: { sessionId: string };
    Querystring: { family?: string; direction?: string; page?: string; pageSize?: string; target?: string; view?: string };
  }>("/api/sessions/:sessionId/routes", async (request, reply) => {
    const sessionId = validId(request.params.sessionId);
    const family = String(request.query.family ?? "").toLowerCase();
    const direction = String(request.query.direction ?? "").toLowerCase();
    const target = request.query.target;
    const view = request.query.view ?? "protocol";
    if (view !== "table" && view !== "protocol") fail(400, "路由查询范围不合法");
    if (view === "table" && !target) fail(400, "查询本地表必须指定目标 IP");
    if (target !== undefined && (typeof target !== "string" || !target.trim())) fail(400, "请输入目标 IP");
    if (family !== "ipv4" && family !== "ipv6") fail(400, "路由地址族必须是 ipv4 或 ipv6");
    if (direction !== "import" && direction !== "export") fail(400, "路由方向必须是 import 或 export");
    const page = pageNumber(request.query.page, 1);
    const pageSize = pageNumber(request.query.pageSize, 200);
    if (!Number.isSafeInteger(page) || page < 1 || page > 5_000) fail(400, "路由页码必须是 1 到 5000 之间的整数");
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200)
      fail(400, "每页路由数量必须是 1 到 200 之间的整数");
    const offset = (page - 1) * pageSize;
    if (!Number.isSafeInteger(offset) || offset > 1_000_000) fail(400, "路由页码超出可查询范围");
    const state = await options.store.read();
    const session = state.sessions.find(item => item.id === sessionId);
    if (!session) fail(404, "会话不存在");
    if (!session.enabled) fail(409, "会话配置已停用，无法读取路由明细");
    const channel = session.channels[family];
    if (!channel.enabled) fail(409, `会话未启用 ${family === "ipv4" ? "IPv4" : "IPv6"} Channel`);
    const node = findNode(state, session.nodeId);
    const result = await inspectProtocolRoutes(node, session.protocolName, family, direction, {
      signal: readSignal(reply),
      tableOnly: view === "table",
      ...(target && { target }),
      table: channel.table,
      limit: pageSize,
      offset,
    });
    if (!result.ok) fail(502, result.error || "无法读取 BIRD 路由明细");
    const payload: RouteDetailsResponse = {
      ...(target && { lookup: { target, view, checkedAt: new Date().toISOString(), inventoryRevision: options.store.revisionOf(state) } }),
      session: { id: session.id, protocolName: session.protocolName },
      family,
      direction,
      table: result.table ?? channel.table ?? (family === "ipv4" ? "master4" : "master6"),
      routes: result.routes,
      truncated: result.truncated,
      limit: result.limit,
      page,
      pageSize,
    };
    return jsonReply(reply, 200, payload);
  });

  app.get<{ Params: { sessionId: string } }>("/api/sessions/:sessionId/protocol", async (request, reply) => {
    const sessionId = validId(request.params.sessionId);
    const state = await options.store.read();
    const session = state.sessions.find(item => item.id === sessionId);
    if (!session) fail(404, "会话不存在");
    if (!session.enabled)
      return jsonReply(reply, 200, {
        session: { id: session.id, protocolName: session.protocolName },
        ok: true,
        output: "配置已停用；不会生成或加载此 BGP 协议。",
        error: null,
      } satisfies ProtocolDetailsResponse);
    const node = findNode(state, session.nodeId);
    const result = await inspectProtocolDetails(node, session.protocolName, RUNTIME_READ_TIMEOUT_MS, readSignal(reply));
    const payload: ProtocolDetailsResponse = {
      session: { id: session.id, protocolName: session.protocolName },
      ok: result.ok,
      output: result.output,
      error: result.error,
    };
    return jsonReply(reply, 200, payload);
  });

  app.post<{
    Params: { sessionId: string };
    Body: unknown;
  }>("/api/sessions/:sessionId/control", async (request, reply) => {
    const sessionId = validId(request.params.sessionId);
    const { action: input, inventoryRevision } = jsonBody(request);
    const action = typeof input === "string" ? input.trim().toLowerCase() : "";
    if (action !== "enable" && action !== "disable") fail(400, "BGP 协议动作只能是 enable 或 disable");
    const stateForLock = await options.store.read();
    const sessionForLock = stateForLock.sessions.find(item => item.id === sessionId);
    if (!sessionForLock) fail(404, "会话不存在");
    const control = await options.withNodeOperationLock(sessionForLock.nodeId, async () => {
      const state = await options.store.read();
      const session = state.sessions.find(item => item.id === sessionId);
      if (!session) fail(404, "会话不存在");
      if (session.nodeId !== sessionForLock.nodeId || session.protocolName !== sessionForLock.protocolName) {
        fail(409, "会话归属或协议名已变化，请刷新后重试", "STATE_CONFLICT");
      }
      if (inventoryRevision !== undefined && (!Number.isSafeInteger(inventoryRevision) || inventoryRevision !== options.store.revisionOf(state))) {
        fail(409, "库存已变化，请刷新并核对会话后重试", "STATE_CONFLICT");
      }
      if (!session.enabled) fail(409, "会话配置已停用，请先应用启用会话");
      const node = findNode(state, session.nodeId);
      const result = await setProtocolState(node, session.protocolName, action === "enable");
      if (!result.ok) fail(502, result.stderr || result.stdout || `无法${action === "enable" ? "启动" : "停止"} BGP 协议`);
      options.addEvent(
        "success",
        `${node.name} 的 BGP 协议 ${session.protocolName} 已${action === "enable" ? "启动" : "停止"}`,
        node.id,
      );
      return {
        sessionId: session.id,
        nodeId: node.id,
        protocolName: session.protocolName,
        action,
        enabled: action === "enable",
        result,
        events: options.getEvents(),
      };
    });
    return jsonReply(reply, 200, control);
  });
};
