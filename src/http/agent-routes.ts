import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { promises as fs } from "node:fs";
import process from "node:process";

import type { AgentBroker } from "../agent-broker.js";
import { AGENT_ID, MAX_RESULT_BYTES, type AgentRegistration, type AgentTaskResult } from "../agent-protocol.js";
import { agentBinaryDigest, agentBinaryFile, normalizeAgentArch } from "../agent-release.js";
import { fail, isPublicError, safeErrorMessage } from "../errors.js";

interface AgentRoutesOptions { broker: AgentBroker; binaryPath?: string; }
type Body = Record<string, unknown>;
interface Identity { nodeId: string; token: string }

function binaryForArch(base: string, requested: unknown): string {
  const arch = normalizeAgentArch(requested);
  if (!arch) throw new Error("不支持的 Agent 架构");
  return agentBinaryFile(base, arch);
}

function invalid(): never {
  fail(400, "Agent 请求参数格式不合法", "INVALID_AGENT_REQUEST");
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !AGENT_ID.test(value)) invalid();
  return value;
}

function text(value: unknown, max: number): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string" || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) invalid();
  return value;
}

function identity(request: FastifyRequest, input: Body): Identity {
  const header = request.headers.authorization;
  // A supplied but malformed Authorization header cannot silently select a
  // different credential from the body. Older installations send only a body.
  const token = header === undefined
    ? (typeof input.token === "string" ? input.token : "")
    : /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] ?? "";
  return { nodeId: identifier(input.nodeId), token };
}

function registration(input: Body, agent: Identity): AgentRegistration {
  if (typeof input.protocolVersion !== "number" || !Number.isSafeInteger(input.protocolVersion)) invalid();
  const caps = input.capabilities ?? [];
  if (!Array.isArray(caps) || caps.length > 100) invalid();
  return {
    ...agent,
    agentVersion: text(input.agentVersion, 80) || "unknown",
    protocolVersion: input.protocolVersion,
    capabilities: [...new Set(caps.map(value => text(value, 128) || invalid()))],
    architecture: text(input.architecture, 80),
    platform: text(input.platform, 80),
    hostname: text(input.hostname, 255),
  };
}

function resultBody(input: Body, nodeId: string, taskId: string): AgentTaskResult {
  const { ok, stdout = "", stderr = "", code } = input;
  if ((input.taskId !== undefined && input.taskId !== taskId) || typeof ok !== "boolean"
    || typeof stdout !== "string" || typeof stderr !== "string"
    || (code != null && typeof code !== "string" && (typeof code !== "number" || !Number.isSafeInteger(code)))) {
    fail(400, "Agent 任务结果格式不合法", "INVALID_AGENT_RESULT");
  }
  if (typeof code === "string") text(code, 128);
  // Only copy fields in the wire contract. Legacy clients may send a token.
  return { nodeId, taskId, ok, stdout, stderr, code: code ?? undefined, result: input.result };
}

/** Share validation and public errors even in standalone plugin deployments. */
async function rpc(
  request: FastifyRequest, reply: FastifyReply, action: (input: Body, agent: Identity) => unknown,
) {
  reply.header("cache-control", "no-store");
  try {
    if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) invalid();
    const input = request.body as Body;
    return await action(input, identity(request, input));
  } catch (error) {
    if (!isPublicError(error)) throw error;
    const status = error.status ?? error.statusCode ?? 500;
    if (status === 429) reply.header("retry-after", "2");
    return reply.code(status).send({ error: safeErrorMessage(error), code: error.code });
  }
}

async function poll(
  request: FastifyRequest, reply: FastifyReply, broker: AgentBroker, { nodeId, token }: Identity, deliveryAck: boolean,
) {
  if (!broker.status(nodeId) && broker.authenticate(nodeId, token)) {
    fail(409, "Agent 需要重新注册", "AGENT_REGISTRATION_REQUIRED");
  }
  const controller = new AbortController();
  const onClose = (): void => controller.abort();
  reply.raw.once("close", onClose);
  try {
    const task = await broker.poll(nodeId, token, 25_000, controller.signal, deliveryAck);
    if (controller.signal.aborted || reply.raw.destroyed || request.raw.socket.destroyed) {
      if (task) broker.requeue(task);
      return reply.hijack();
    }
    if (task) {
      const interrupted = (): void => broker.requeue(task);
      reply.raw.once("close", interrupted);
      reply.raw.once("finish", () => reply.raw.off("close", interrupted));
    }
    return reply.send({ task });
  } finally {
    reply.raw.off("close", onClose);
  }
}

export const agentRoutes: FastifyPluginAsync<AgentRoutesOptions> = async (app, { broker, binaryPath }) => {
  app.get<{ Querystring: { arch?: string } }>("/api/agent/releases/latest/download", async (request, reply) => {
    if (!binaryPath) return reply.code(404).send({ error: "Agent 二进制尚未发布" });
    try {
      const file = await fs.open(binaryForArch(binaryPath, request.query.arch ?? process.arch), "r");
      try {
        // Stream the same file that supplied the length even during replacement.
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error("Agent 二进制不存在");
        return reply.type("application/octet-stream").header("content-length", stat.size).send(file.createReadStream());
      } catch (error) {
        await file.close();
        throw error;
      }
    } catch { return reply.code(404).send({ error: "Agent 二进制不存在" }); }
  });
  app.get<{ Querystring: { arch?: string } }>("/api/agent/releases/latest/checksum", async (request, reply) => {
    if (!binaryPath) return reply.code(404).send({ error: "Agent 二进制尚未发布" });
    try {
      const digest = await agentBinaryDigest(binaryForArch(binaryPath, request.query.arch ?? process.arch));
      return reply.type("text/plain; charset=utf-8").send(`${digest}\n`);
    } catch { return reply.code(404).send({ error: "Agent 二进制不存在" }); }
  });

  app.post("/api/agent/register", (request, reply) => rpc(request, reply, async (input, agent) => {
    const result = await broker.register(registration(input, agent));
    return { ok: true, ...result };
  }));

  app.post("/api/agent/heartbeat", (request, reply) => rpc(request, reply, (input, agent) => {
    const taskId = input.taskId === undefined ? undefined : identifier(input.taskId);
    const deliveryId = input.deliveryId === undefined ? undefined : identifier(input.deliveryId);
    if (deliveryId && !taskId) invalid();
    return { ok: true, ...broker.heartbeat(agent.nodeId, agent.token, taskId, deliveryId) };
  }));

  app.post("/api/agent/tasks/poll", (request, reply) => rpc(request, reply, (input, agent) => {
    if (input.deliveryAck !== undefined && typeof input.deliveryAck !== "boolean") invalid();
    return poll(request, reply, broker, agent, input.deliveryAck === true);
  }));

  app.post<{ Params: { taskId: string } }>("/api/agent/tasks/:taskId/result", {
    bodyLimit: MAX_RESULT_BYTES,
    handler: (request, reply) => rpc(request, reply, (input, { nodeId, token }) => {
      const deliveryId = input.deliveryId === undefined ? undefined : identifier(input.deliveryId);
      const result = resultBody(input, nodeId, identifier(request.params.taskId));
      const accepted = broker.result(result, token, deliveryId);
      return deliveryId ? { ok: true, accepted } : { ok: true };
    }),
  });
};
