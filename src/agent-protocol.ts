import type { NodeCommandResponse } from "../packages/contracts/src/api.js";

export const AGENT_PROTOCOL_VERSION = 1;
export const DELIVERY_ACK_CAPABILITY = "task.delivery_ack";
export const RULE_TRANSACTION_METHOD = "network.ip_rules.transaction";
export const MAX_TASK_PARAMETER_BYTES = 16 * 1024 * 1024;
export const MAX_RESULT_BYTES = 20 * 1024 * 1024;
export const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface AgentRegistration {
  nodeId: string;
  token: string;
  agentVersion: string;
  protocolVersion: number;
  capabilities?: string[];
  platform?: string;
  architecture?: string;
  hostname?: string;
}

export interface AgentTask {
  taskId: string;
  nodeId: string;
  method: string;
  params: Record<string, unknown>;
  createdAt: string;
  deadlineAt: string;
  /** A new value on every handoff. Absent on a legacy poll. */
  deliveryId?: string;
}

export interface AgentTaskResult extends NodeCommandResponse {
  taskId: string;
  nodeId: string;
  result?: unknown;
}

const READ_METHODS = new Set([
  "system.info", "system.interfaces", "network.ip_rules.inspect",
  "bird.query", "bird.compare", "bird.inspect", "bird.protocol", "bird.routes", "bird.ospf", "bird.access",
]);

export const AGENT_METHODS: ReadonlySet<string> = new Set([
  ...READ_METHODS, "network.ip_rules", RULE_TRANSACTION_METHOD, "bird.validate", "bird.stage", "bird.apply",
  "bird.control", "bird.repair", "bird.rollback", "bird.protocol_state", "legacy.exec", "agent.self_upgrade",
]);

export function isBackgroundMethod(method: string): boolean {
  return READ_METHODS.has(method);
}

/** Check on admission and again when a node reconnects with a different Agent. */
export function incompatibleTask(
  agent: { capabilities: string[]; agentVersion: string }, method: string, parameterBytes: number,
): string | null {
  // Before capabilities were added, a missing/empty list meant "unknown".
  const explicit = method === RULE_TRANSACTION_METHOD || ["bird.query", "bird.control", "bird.compare", "bird.repair"].includes(method);
  if ((agent.capabilities.length || explicit) && !agent.capabilities.includes(method)) {
    return `当前 Agent 版本（${agent.agentVersion}）不支持 ${method}，请先升级 Agent`;
  }
  if (parameterBytes > 1_900_000 && !agent.capabilities.includes("task.large_payload")) {
    return `当前 Agent 版本（${agent.agentVersion}）无法接收超过 2 MiB 的配置，请先升级 Agent`;
  }
  return null;
}
