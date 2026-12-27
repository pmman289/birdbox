import type { FastifyPluginAsync } from "fastify";
import { MAX_BATCH_AGENTS, knownAgentVersion } from "../../packages/contracts/src/agent-upgrades.js";
import type { AgentBatchUpgradeInput, AgentBroker } from "../agent-broker.js";
import { buildAgentUpgradeParams } from "../agent-release.js";
import { fail } from "../errors.js";
import { jsonBody, jsonReply, validId } from "./admin-json.js";

export interface UpgradeRouteOptions {
  agentBroker: AgentBroker;
  agentPublicUrl?: string;
  agentBinaryPath?: string;
  appVersion?: string;
}

/** Administrative upgrade endpoints are mounted under the authenticated
 * scope. The public Agent RPC plugin never registers these operations. */
export const upgradeRoutes: FastifyPluginAsync<UpgradeRouteOptions> = async (app, options) => {
  const upgradeParams = async (architecture: string | null): Promise<Record<string, unknown>> => {
    if (!options.agentPublicUrl || !options.agentBinaryPath || !options.appVersion)
      fail(503, "Agent 发布包尚未配置", "AGENT_RELEASE_MISSING");
    return buildAgentUpgradeParams({
      architecture,
      publicUrl: options.agentPublicUrl,
      binaryBase: options.agentBinaryPath,
      version: options.appVersion,
    });
  };
  app.get("/api/agent/status", async (_request, reply) =>
    jsonReply(reply, 200, {
      agents: options.agentBroker.statuses(),
      targetVersion: options.appVersion,
      versions: options.agentBroker.versions(),
      tasks: options.agentBroker.stats(),
      upgrade: options.agentBroker.singleUpgradeStatus?.(),
      upgradeWarning: options.agentBroker.upgradeWarning?.(),
    }),
  );
  app.get("/api/agent/upgrades/batch", async (_request, reply) =>
    jsonReply(reply, 200, {
      job: options.agentBroker.batchUpgradeStatus(), upgradeWarning: options.agentBroker.upgradeWarning?.(),
      history: options.agentBroker.previousBatchUpgrades?.(),
    }),
  );
  app.post("/api/agent/upgrades/batch", async (request, reply) => {
    const body = jsonBody(request);
    const raw = body.nodes;
    if (body.expectedTarget !== undefined && body.expectedTarget !== options.appVersion) {
      fail(409, "主控目标已变化，请重新核对运行版本", "UPGRADE_TARGET_CHANGED");
    }
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BATCH_AGENTS) {
      fail(400, "请选择 1 至 100 个 Agent 节点", "INVALID_BATCH_UPGRADE_NODES");
    }
    const seen = new Set<string>();
    const inputs: AgentBatchUpgradeInput[] = [];
    for (const value of raw) {
      if (!value || typeof value !== "object" || Array.isArray(value))
        fail(400, "批量升级节点参数不合法", "INVALID_BATCH_UPGRADE_NODE");
      const record = value as Record<string, unknown>;
      if (typeof record.nodeId !== "string") fail(400, "批量升级节点参数不合法", "INVALID_BATCH_UPGRADE_NODE");
      const nodeId = validId(record.nodeId);
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      if (
        record.params !== undefined &&
        (typeof record.params !== "object" || record.params === null || Array.isArray(record.params))
      )
        fail(400, "批量升级参数不合法", "INVALID_BATCH_UPGRADE_PARAMS");
      const target = options.agentBroker.currentRegistration(nodeId);
      if (record.expectedVersion !== undefined && (!target || !knownAgentVersion(record.expectedVersion)
        || target.status.agentVersion !== record.expectedVersion
        || target.status.agentVersion === options.appVersion)) {
        fail(409, "所选节点的运行版本或在线状态已变化，请重新核对", "UPGRADE_VERSION_CHANGED");
      }
      if (!target) {
        inputs.push({ nodeId, params: {}, skipReason: "Agent 当前未连接", skipKind: "offline" });
      } else if (!knownAgentVersion(target.status.agentVersion)) {
        inputs.push({ nodeId, params: {}, skipReason: "运行版本未知，请核对 Agent 注册信息", skipKind: "version_unknown" });
      } else if (target.status.agentVersion === options.appVersion) {
        inputs.push({ nodeId, params: {}, skipReason: `已是最新版本 ${options.appVersion}`, skipKind: "current" });
      } else {
        inputs.push({ nodeId, params: await upgradeParams(target.status.architecture), isCurrent: target.isCurrent });
      }
    }
    if (!inputs.length) fail(400, "请选择至少一个不同的 Agent 节点", "INVALID_BATCH_UPGRADE_NODES");
    try {
      const job = options.agentBroker.startBatchUpgrade(inputs, options.appVersion);
      await options.agentBroker.upgradeCheckpoint?.();
      return jsonReply(reply, 202, { job });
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
    if (options.appVersion && target.status.agentVersion === options.appVersion) {
      fail(409, "Agent 已运行目标版本，无需重复升级。如需重装，请使用重新安装脚本。", "AGENT_ALREADY_CURRENT");
    }
    if (!options.agentBroker.beginSingleUpgrade()) {
      fail(409, "已有 Agent 升级任务正在执行，请等待完成", "AGENT_UPGRADE_RUNNING");
    }
    try {
      const params = await upgradeParams(target.status.architecture);
      if (!target.isCurrent()) fail(409, "Agent 已重新注册，请核对版本和架构后重新升级", "AGENT_REGISTRATION_CHANGED");
      const result = await options.agentBroker.singleUpgrade({ nodeId, params, isCurrent: target.isCurrent });
      return jsonReply(reply, result.ok ? 202 : 502, result);
    } finally {
      options.agentBroker.endSingleUpgrade();
    }
  });
};
