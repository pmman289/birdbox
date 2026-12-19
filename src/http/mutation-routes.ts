import { fail } from "../errors.js";
import { jsonBody, jsonReply, readSignal } from "./admin-json.js";
import type { FastifyPluginAsync, FastifyReply } from "fastify";

import type { PolicyCollection } from "../../packages/contracts/src/inventory.js";
import type { MutationResult, MutationService } from "../application-contracts.js";
import { requireAuthentication, type SessionOptions } from "./request-session.js";
import type { AgentBatchUpgradeInput, AgentBroker } from "../agent-broker.js";
import { buildAgentUpgradeParams } from "../agent-release.js";

interface MutationRoutesOptions extends SessionOptions {
  service: MutationService;
  agentBroker: AgentBroker;
  agentPublicUrl?: string;
  agentBinaryPath?: string;
  appVersion?: string;
}

const RESOURCE_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function mutationReply(reply: FastifyReply, result: MutationResult): FastifyReply {
  return jsonReply(reply, result.status, result.payload);
}

/** A closed response cancels only disposable preview work. Never cancel a commit here. */
async function previewReply(reply: FastifyReply, run: (signal: AbortSignal) => Promise<MutationResult>) {
  return mutationReply(reply, await run(readSignal(reply)));
}

function validId(value: string): string {
  if (!RESOURCE_ID_RE.test(value)) fail(404, "接口不存在");
  return value;
}

function validScriptDeliveryToken(value: string): string {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(value)) fail(404, "准备脚本不存在或已过期");
  return value;
}

function policyCollection(value: string): PolicyCollection {
  if (value === "defines" || value === "functions" || value === "filters") return value;
  fail(404, "接口不存在");
}

export const mutationRoutes: FastifyPluginAsync<MutationRoutesOptions> = async (app, options) => {
  const upgradeParams = async (architecture: string | null): Promise<Record<string, unknown>> => {
    if (!options.agentPublicUrl || !options.agentBinaryPath || !options.appVersion) fail(503, "Agent 发布包尚未配置", "AGENT_RELEASE_MISSING");
    return buildAgentUpgradeParams({ architecture, publicUrl: options.agentPublicUrl, binaryBase: options.agentBinaryPath, version: options.appVersion });
  };
  app.addHook("onRequest", async (request, reply) => {
    if (request.method === "GET" && request.routeOptions.url === "/api/nodes/setup-script/:deliveryToken") return;
    if (!await requireAuthentication(request, reply, options)) return reply;
  });

  app.get<{ Params: { deliveryToken: string } }>("/api/nodes/setup-script/:deliveryToken", async (request, reply) => {
    const script = await options.service.getNodeSetupScript(validScriptDeliveryToken(request.params.deliveryToken));
    return reply.code(200).headers({
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "content-disposition": "inline; filename=birdbox-node-setup.sh",
      "x-content-type-options": "nosniff",
    }).send(script);
  });
  app.post("/api/nodes/setup-script", async (request, reply) => mutationReply(reply, await options.service.createNodeSetupScript(jsonBody(request))));
  app.post<{ Params: { nodeId: string } }>("/api/nodes/:nodeId/reinstall-script", async (request, reply) => mutationReply(reply, await options.service.createNodeReinstallScript(validId(request.params.nodeId))));
  app.post<{ Params: { nodeId: string } }>("/api/nodes/:nodeId/agent-upgrade-script", async (request, reply) => mutationReply(reply, await options.service.createNodeAgentUpgradeScript(validId(request.params.nodeId))));
  app.post<{ Params: { nodeId: string } }>("/api/nodes/:nodeId/promote-agent", async (request, reply) => mutationReply(reply, await options.service.promoteNodeToAgent(validId(request.params.nodeId))));
  app.post("/api/nodes/test", async (request, reply) => previewReply(reply, signal => options.service.testNode(jsonBody(request), signal)));
  app.post("/api/nodes", async (request, reply) => mutationReply(reply, await options.service.createNode(jsonBody(request))));
  app.put<{ Params: { nodeId: string } }>("/api/nodes/:nodeId", async (request, reply) => mutationReply(reply, await options.service.updateNode(validId(request.params.nodeId), jsonBody(request))));
  app.delete<{ Params: { nodeId: string }; Querystring: { force?: string } }>("/api/nodes/:nodeId", async (request, reply) => mutationReply(reply, await options.service.deleteNode(validId(request.params.nodeId), request.query.force === "true", jsonBody(request))));
  app.get("/api/agent/status", async (_request, reply) => jsonReply(reply, 200, { agents: options.agentBroker.statuses(), versions: options.agentBroker.versions(), tasks: options.agentBroker.stats() }));
  app.get("/api/agent/upgrades/batch", async (_request, reply) => jsonReply(reply, 200, { job: options.agentBroker.batchUpgradeStatus() }));
  app.post("/api/agent/upgrades/batch", async (request, reply) => {
    const body = jsonBody(request);
    const raw = body.nodes;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
      fail(400, "请选择 1 至 100 个 Agent 节点", "INVALID_BATCH_UPGRADE_NODES");
    }
    const seen = new Set<string>();
    const inputs: AgentBatchUpgradeInput[] = [];
    for (const value of raw) {
      if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "批量升级节点参数不合法", "INVALID_BATCH_UPGRADE_NODE");
      const record = value as Record<string, unknown>;
      const nodeId = validId(String(record.nodeId ?? ""));
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      if (record.params !== undefined && (typeof record.params !== "object" || record.params === null || Array.isArray(record.params))) fail(400, "批量升级参数不合法", "INVALID_BATCH_UPGRADE_PARAMS");
      const target = options.agentBroker.currentRegistration(nodeId);
      if (!target) {
        inputs.push({ nodeId, params: {}, skipReason: "Agent 当前未连接" });
      } else if (target.status.agentVersion === options.appVersion) {
        inputs.push({ nodeId, params: {}, skipReason: `已是最新版本 ${options.appVersion}` });
      } else {
        inputs.push({ nodeId, params: await upgradeParams(target.status.architecture), isCurrent: target.isCurrent });
      }
    }
    if (!inputs.length) fail(400, "请选择至少一个不同的 Agent 节点", "INVALID_BATCH_UPGRADE_NODES");
    try {
      return jsonReply(reply, 202, { job: options.agentBroker.startBatchUpgrade(inputs) });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "BATCH_UPGRADE_RUNNING") fail(409, "已有 Agent 批量升级任务正在执行，请等待完成", code);
      throw error;
    }
  });
  app.post<{ Params: { nodeId: string } }>("/api/agent/nodes/:nodeId/upgrade", async (request, reply) => {
    const nodeId = validId(request.params.nodeId);
    const target = options.agentBroker.currentRegistration(nodeId);
    if (!target) {
      fail(409, "Agent 当前未连接，无法下发升级任务", "AGENT_OFFLINE");
    }
    jsonBody(request);
    if (!options.agentBroker.beginSingleUpgrade()) {
      fail(409, "已有 Agent 升级任务正在执行，请等待完成", "AGENT_UPGRADE_RUNNING");
    }
    try {
      const params = await upgradeParams(target.status.architecture);
      if (!target.isCurrent()) fail(409, "Agent 已重新注册，请核对版本和架构后重新升级", "AGENT_REGISTRATION_CHANGED");
      const result = await options.agentBroker.dispatch(nodeId, "agent.self_upgrade", params, 10 * 60 * 1000);
      return jsonReply(reply, result.ok ? 200 : 502, result);
    } finally {
      options.agentBroker.endSingleUpgrade();
    }
  });

  app.post<{ Params: { nodeId: string } }>("/api/nodes/:nodeId/peers", async (request, reply) => mutationReply(reply, await options.service.createPeer(validId(request.params.nodeId), jsonBody(request))));
  app.put<{ Params: { peerId: string } }>("/api/peers/:peerId", async (request, reply) => mutationReply(reply, await options.service.updatePeer(validId(request.params.peerId), jsonBody(request))));
  app.delete<{ Params: { peerId: string } }>("/api/peers/:peerId", async (request, reply) => mutationReply(reply, await options.service.deletePeer(validId(request.params.peerId), jsonBody(request))));

  app.post("/api/statics/preview", async (request, reply) => previewReply(reply, signal => options.service.previewStatic(jsonBody(request), signal)));
  app.post("/api/statics", async (request, reply) => mutationReply(reply, await options.service.createStatic(jsonBody(request))));
  app.put<{ Params: { resourceId: string } }>("/api/statics/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updateStatic(validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { resourceId: string } }>("/api/statics/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deleteStatic(validId(request.params.resourceId), jsonBody(request))));
  for (const kind of ["directs", "kernels"] as const) {
    app.get<{ Querystring: { id?: string } }>(`/api/${kind}/editor-context`, async (request, reply) => mutationReply(reply, await options.service.getSystemProtocolContext(kind, request.query.id ? validId(request.query.id) : null)));
    app.post(`/api/${kind}/preview`, async (request, reply) => previewReply(reply, signal => options.service.previewSystemProtocol(kind, jsonBody(request), signal)));
  }
  app.post("/api/directs", async (request, reply) => mutationReply(reply, await options.service.createDirect(jsonBody(request))));
  app.put<{ Params: { resourceId: string } }>("/api/directs/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updateDirect(validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { resourceId: string } }>("/api/directs/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deleteDirect(validId(request.params.resourceId), jsonBody(request))));
  app.post("/api/pipes/preview", async (request, reply) => previewReply(reply, signal => options.service.previewPipe(jsonBody(request), signal)));
  app.post("/api/pipes", async (request, reply) => mutationReply(reply, await options.service.createPipe(jsonBody(request))));
  app.put<{ Params: { resourceId: string } }>("/api/pipes/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updatePipe(validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { resourceId: string } }>("/api/pipes/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deletePipe(validId(request.params.resourceId), jsonBody(request))));
  app.post("/api/kernels", async (request, reply) => mutationReply(reply, await options.service.createKernel(jsonBody(request))));
  app.put<{ Params: { resourceId: string } }>("/api/kernels/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updateKernel(validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { resourceId: string } }>("/api/kernels/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deleteKernel(validId(request.params.resourceId), jsonBody(request))));

  app.get<{ Querystring: { id?: string } }>("/api/rpki/editor-context", async (request, reply) => mutationReply(reply, await options.service.getRpkiContext(request.query.id ? validId(request.query.id) : null)));
  app.post("/api/rpki/preview", async (request, reply) => previewReply(reply, signal => options.service.previewRpki(jsonBody(request), signal)));
  app.post("/api/rpki", async (request, reply) => mutationReply(reply, await options.service.createRpki(jsonBody(request))));
  app.put<{ Params: { resourceId: string } }>("/api/rpki/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updateRpki(validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { resourceId: string } }>("/api/rpki/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deleteRpki(validId(request.params.resourceId), jsonBody(request))));

  app.get<{ Params: { resourceId: string }; Querystring: { nodeId?: string } }>("/api/source-policies/:resourceId/plan", async (request, reply) => mutationReply(reply, await options.service.getSourcePolicyPlan(validId(request.params.resourceId), typeof request.query.nodeId === "string" ? request.query.nodeId : null)));
  app.get<{ Querystring: { id?: string } }>("/api/source-policies/editor-context", async (request, reply) => mutationReply(reply, await options.service.getSourcePolicyContext(typeof request.query.id === "string" ? validId(request.query.id) : undefined)));
  app.post("/api/source-policies/preview", async (request, reply) => previewReply(reply, signal => options.service.previewSourcePolicy(jsonBody(request), signal)));
  app.post("/api/source-policies", async (request, reply) => mutationReply(reply, await options.service.createSourcePolicy(jsonBody(request))));
  app.put<{ Params: { resourceId: string } }>("/api/source-policies/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updateSourcePolicy(validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { resourceId: string } }>("/api/source-policies/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deleteSourcePolicy(validId(request.params.resourceId), jsonBody(request))));

  for (const collection of ["functions", "filters"] as const) {
    app.get<{ Querystring: { id?: string } }>(`/api/${collection}/editor-context`, async (request, reply) => mutationReply(reply, await options.service.getPolicyContext(collection, request.query.id ? validId(request.query.id) : null)));
    app.post(`/api/${collection}/preview`, async (request, reply) => previewReply(reply, signal => options.service.previewPolicy(collection, jsonBody(request), signal)));
  }
  app.get<{ Querystring: { id?: string } }>("/api/defines/editor-context", async (request, reply) => mutationReply(reply, await options.service.getDefineContext(request.query.id ? validId(request.query.id) : null)));
  app.post("/api/defines/preview", async (request, reply) => previewReply(reply, signal => options.service.previewDefine(jsonBody(request), signal)));
  app.post<{ Params: { collection: string } }>("/api/:collection(defines|functions|filters)", async (request, reply) => mutationReply(reply, await options.service.createPolicy(policyCollection(request.params.collection), jsonBody(request))));
  app.post("/api/defines/irr/resolve", async (request, reply) => previewReply(reply, signal => options.service.resolveIrrDefine(jsonBody(request), signal)));
  app.post<{ Params: { resourceId: string } }>("/api/defines/:resourceId/sync", async (request, reply) => mutationReply(reply, await options.service.syncIrrDefine(validId(request.params.resourceId), jsonBody(request))));
  app.post<{ Params: { collection: string; resourceId: string } }>("/api/:collection(defines|functions)/:resourceId/move", async (request, reply) => {
    const body = jsonBody(request);
    const direction = String(body.direction ?? "");
    if (direction !== "up" && direction !== "down") fail(400, "资源移动方向不合法");
    const collection = request.params.collection;
    if (collection !== "defines" && collection !== "functions") fail(404, "接口不存在");
    return mutationReply(reply, await options.service.movePolicy(collection, validId(request.params.resourceId), direction, body));
  });
  app.put<{ Params: { collection: string; resourceId: string } }>("/api/:collection(defines|functions|filters)/:resourceId", async (request, reply) => mutationReply(reply, await options.service.updatePolicy(policyCollection(request.params.collection), validId(request.params.resourceId), jsonBody(request))));
  app.delete<{ Params: { collection: string; resourceId: string } }>("/api/:collection(defines|functions|filters)/:resourceId", async (request, reply) => mutationReply(reply, await options.service.deletePolicy(policyCollection(request.params.collection), validId(request.params.resourceId), jsonBody(request))));

  app.get<{ Querystring: { nodeId?: string; peerId?: string; previewId?: string } }>("/api/sessions/editor-context", async (request, reply) => {
    const { nodeId, peerId, previewId } = request.query;
    return mutationReply(reply, await options.service.getSessionContext(validId(nodeId ?? ""), validId(peerId ?? ""), previewId));
  });
  app.post("/api/sessions/preview", async (request, reply) => previewReply(reply, signal => options.service.previewSession(jsonBody(request), signal)));
  app.post("/api/sessions/apply", async (request, reply) => mutationReply(reply, await options.service.applySession(jsonBody(request))));
  app.delete<{ Params: { sessionId: string } }>("/api/sessions/:sessionId", async (request, reply) => mutationReply(reply, await options.service.deleteSession(validId(request.params.sessionId), jsonBody(request))));

  app.get<{ Querystring: { previewId?: string } }>("/api/ibgp-domains", async (request, reply) =>
    mutationReply(reply, await options.service.listIbgpDomains(request.query.previewId)));
  app.post("/api/ibgp-domains/preview", async (request, reply) => previewReply(reply, signal => options.service.previewIbgpDomain(jsonBody(request), signal)));
  app.post("/api/ibgp-domains", async (request, reply) => mutationReply(reply, await options.service.createIbgpDomain(jsonBody(request))));
  app.put<{ Params: { domainId: string } }>("/api/ibgp-domains/:domainId", async (request, reply) => mutationReply(reply, await options.service.updateIbgpDomain(validId(request.params.domainId), jsonBody(request))));
  app.delete<{ Params: { domainId: string } }>("/api/ibgp-domains/:domainId", async (request, reply) => mutationReply(reply, await options.service.deleteIbgpDomain(validId(request.params.domainId), jsonBody(request))));
  app.patch<{ Params: { domainId: string } }>("/api/ibgp-domains/:domainId/layout", async (request, reply) => mutationReply(reply, await options.service.updateIbgpDomainLayout(validId(request.params.domainId), jsonBody(request))));

  app.get<{ Querystring: { previewId?: string } }>("/api/ospf", async (request, reply) =>
    mutationReply(reply, await options.service.listOspfDomains(request.query.previewId)));
  app.patch("/api/ospf/layout", async (request, reply) => mutationReply(reply, await options.service.updateOspfLayout(jsonBody(request))));
  app.post("/api/ospf/preview", async (request, reply) => previewReply(reply, signal => options.service.previewOspfDomain(jsonBody(request), signal)));
  app.post("/api/ospf/render", async (request, reply) => mutationReply(reply, await options.service.renderOspfDomain(jsonBody(request))));
  app.post("/api/ospf", async (request, reply) => mutationReply(reply, await options.service.createOspfDomain(jsonBody(request))));
  app.put<{ Params: { domainId: string } }>("/api/ospf/:domainId", async (request, reply) => mutationReply(reply, await options.service.updateOspfDomain(validId(request.params.domainId), jsonBody(request))));
  app.delete<{ Params: { domainId: string } }>("/api/ospf/:domainId", async (request, reply) => mutationReply(reply, await options.service.deleteOspfDomain(validId(request.params.domainId), jsonBody(request))));
  app.patch<{ Params: { domainId: string } }>("/api/ospf/:domainId/layout", async (request, reply) => mutationReply(reply, await options.service.updateOspfDomainLayout(validId(request.params.domainId), jsonBody(request))));
};
