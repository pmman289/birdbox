import { randomUUID } from "node:crypto";

import { DOWNLOAD_WAIT_MS } from "../packages/contracts/src/agent-upgrades.js";
import { AgentUpgrades, type AgentBatchUpgradeInput } from "./agent-upgrades.js";
import type { WithNodeLock } from "./deployment-coordinator.js";
import type { StateDatabase, StateReplacement } from "./database.js";
import {
  AGENT_ID, AGENT_METHODS, AGENT_PROTOCOL_VERSION, DELIVERY_ACK_CAPABILITY, MAX_TASK_PARAMETER_BYTES,
  incompatibleTask, isBackgroundMethod, type AgentRegistration, type AgentTask, type AgentTaskResult,
} from "./agent-protocol.js";
import { AgentTaskQueue } from "./agent-task-queue.js";
import { AgentCredentials } from "./agent-credentials.js";
import { logger } from "./logger.js";
import { fail } from "./errors.js";

export interface AgentBrokerOptions {
  database: StateDatabase;
  withUpgradeLock?: WithNodeLock;
  withHandoverLock?: WithNodeLock;
  makeId?: (prefix: string) => string;
  onEvent?: (level: string, message: string, nodeId?: string | null) => void;
}

interface AgentState {
  nodeId: string;
  connected: boolean;
  registeredAt: string;
  lastSeenAt: string;
  agentVersion: string;
  protocolVersion: number;
  capabilities: string[];
  platform: string | null;
  architecture: string | null;
  hostname: string | null;
}
interface DispatchOptions {
  signal?: AbortSignal;
  upgradeQueued?: (taskId: string) => void;
  /** State-changing tasks are never delivered concurrently for the same node. */
  exclusive?: boolean;
}

export type { AgentBatchUpgradeInput };

export class AgentBroker {
  readonly #credentials: AgentCredentials;
  readonly #withUpgradeLock?: WithNodeLock;
  readonly #withHandoverLock?: WithNodeLock;
  // Keep the credential key separate from the status exposed to operators.
  readonly #owners = new Map<string, string>();
  readonly #makeId: (prefix: string) => string;
  readonly #onEvent: (level: string, message: string, nodeId?: string | null) => void;
  readonly #agents = new Map<string, AgentState>();
  readonly #tasks = new AgentTaskQueue();
  /** Nodes whose binary was replaced and are expected to re-register shortly. */
  readonly #restarting = new Map<string, number>();
  readonly #upgrades: AgentUpgrades;
  #closed = false;

  constructor(options: AgentBrokerOptions) {
    this.#credentials = new AgentCredentials(options.database, id => this.#disconnect(id));
    this.#withUpgradeLock = options.withUpgradeLock;
    this.#withHandoverLock = options.withHandoverLock;
    this.#makeId = options.makeId ?? ((prefix) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`);
    this.#onEvent = options.onEvent ?? (() => undefined);
    this.#upgrades = new AgentUpgrades({
      database: options.database, makeId: this.#makeId, onEvent: this.#onEvent,
      connected: id => !!this.status(id)?.connected,
      dispatch: ({ nodeId, params }, upgradeQueued) =>
        this.dispatch(nodeId, "agent.self_upgrade", params, DOWNLOAD_WAIT_MS, { upgradeQueued }),
    });
  }

  async initialize(): Promise<void> {
    await this.#credentials.initialize();
    await this.#upgrades.initialize();
  }

  provisionNode<T>(nodeId: string, commit: (...changes: StateReplacement[]) => Promise<T>) {
    return this.#credentials.provisionNode(nodeId, commit);
  }

  issueToken(nodeId: string, options?: { preserveExisting?: boolean; sshMigrationTarget?: string }) {
    return this.#credentials.issueToken(nodeId, options);
  }

  hasCredential(nodeId: string) { return this.#credentials.hasCredential(nodeId); }
  blockRemovedNode(nodeId: string) { this.#credentials.blockRemovedNode(nodeId); }
  revokeRemovedNode(nodeId: string) { return this.#credentials.revokeRemovedNode(nodeId); }
  rotateToken(nodeId: string) { return this.issueToken(nodeId); }
  revoke(nodeId: string) { return this.#credentials.revoke(nodeId); }
  authenticate(nodeId: string, token: string) { return this.#credentials.authenticate(nodeId, token); }
  canRegister(nodeId: string, token: string) { return this.#credentials.canRegister(nodeId, token); }

  #requireCredential(nodeId: string, token: string): string {
    const identity = this.#credentials.identity(nodeId, token);
    if (!identity) fail(401, "Agent 凭据无效或已撤销", "AGENT_AUTH_REQUIRED");
    return identity;
  }

  #disconnect(nodeId: string): void {
    this.#owners.delete(nodeId);
    this.#agents.delete(nodeId);
    this.#restarting.delete(nodeId);
    this.#upgrades.registered(nodeId, null);
    this.#tasks.disconnect(nodeId, "AGENT_CREDENTIAL_CHANGED", "Agent 凭据已变更，请重新注册");
  }

  async register(input: AgentRegistration): Promise<{ heartbeatIntervalSeconds: number; protocolVersion: number }> {
    await this.#credentials.ensureKnown(input.nodeId);
    this.#requireCredential(input.nodeId, input.token);
    if (this.#closed) fail(503, "主控正在关闭", "CONTROLLER_STOPPING");
    if (input.protocolVersion !== AGENT_PROTOCOL_VERSION) fail(409, "Agent 协议版本不兼容", "AGENT_PROTOCOL_MISMATCH");
    const lock = this.#withHandoverLock;
    await this.#credentials.activate(input.nodeId, input.token,
      (identity, changed) => this.#register(input, identity, changed),
      lock ? operation => lock(input.nodeId, operation) : undefined,
    );
    return { heartbeatIntervalSeconds: 15, protocolVersion: AGENT_PROTOCOL_VERSION };
  }

  #register(input: AgentRegistration, identity: string, changed: boolean): void {
    if (this.#closed) fail(503, "主控正在关闭", "CONTROLLER_STOPPING");
    const now = new Date().toISOString();
    this.#restarting.delete(input.nodeId);
    const previous = this.#agents.get(input.nodeId);
    const agent: AgentState = {
      nodeId: input.nodeId,
      connected: true,
      registeredAt: changed ? now : previous?.registeredAt ?? now,
      lastSeenAt: now,
      agentVersion: String(input.agentVersion || "unknown").slice(0, 80),
      protocolVersion: input.protocolVersion,
      capabilities: Array.isArray(input.capabilities) ? input.capabilities.slice(0, 100).map(value => String(value).slice(0, 128)) : [],
      platform: input.platform ? String(input.platform).slice(0, 80) : null,
      architecture: input.architecture ? String(input.architecture).slice(0, 80) : null,
      hostname: input.hostname ? String(input.hostname).slice(0, 255) : null,
    };
    this.#owners.set(input.nodeId, identity);
    this.#agents.set(input.nodeId, agent);
    this.#tasks.registrationChanged(input.nodeId, agent, changed);
    this.#upgrades.registered(input.nodeId, changed ? null : agent.agentVersion);
    if (changed || !previous || previous.agentVersion !== agent.agentVersion) {
      logger.info("Agent 已注册", { nodeId: input.nodeId, version: agent.agentVersion });
      this.#onEvent("success", `Agent ${input.nodeId} 已注册`, input.nodeId);
    }
  }

  heartbeat(nodeId: string, token: string, taskId?: string, deliveryId?: string): { cancelled?: boolean; accepted?: boolean } {
    const owner = this.#requireCredential(nodeId, token);
    this.#touch(nodeId, owner);
    if (taskId && deliveryId) return { accepted: this.#tasks.confirm(nodeId, owner, taskId, deliveryId) };
    return taskId ? { cancelled: !this.#tasks.delivered(nodeId, owner, taskId) } : {};
  }

  #touch(nodeId: string, owner: string): void {
    const state = this.#agents.get(nodeId);
    if (state && this.#owners.get(nodeId) === owner) {
      state.connected = true;
      state.lastSeenAt = new Date().toISOString();
    }
  }

  status(nodeId: string): AgentState | null {
    const item = this.#agents.get(nodeId);
    if (!item) return null;
    const connected = !this.#closed && !this.#isRestarting(nodeId) && Date.now() - Date.parse(item.lastSeenAt) < 45_000;
    return { ...item, connected, capabilities: [...item.capabilities] };
  }

  /** Bind an operation to this registration. Heartbeats update the same
   * record in place. Reinstall, reconnect or rotation replaces or removes it. */
  currentRegistration(nodeId: string, sshMigrationTarget?: string) {
    const registration = this.#agents.get(nodeId);
    const status = this.status(nodeId);
    if (!registration || !status?.connected) return null;
    if (sshMigrationTarget !== undefined
        && !this.#credentials.matchesMigrationTarget(nodeId, this.#owners.get(nodeId), sshMigrationTarget)) {
      fail(409, "当前 Agent 未绑定此 SSH 目标。请为最新节点重新生成升级脚本并在目标主机上安装。", "AGENT_MIGRATION_TARGET_CHANGED");
    }
    return { status, isCurrent: () => this.#agents.get(nodeId) === registration };
  }

  #isRestarting(nodeId: string): boolean {
    const restartingAt = this.#restarting.get(nodeId);
    if (restartingAt && Date.now() - restartingAt > 5 * 60_000) {
      this.#restarting.delete(nodeId);
      return false;
    }
    return this.#restarting.has(nodeId);
  }
  statuses(): AgentState[] { return [...this.#agents.keys()].map((nodeId) => this.status(nodeId)!).filter(Boolean); }

  /** Read-only Agent version inventory used by the dashboard and diagnostics. */
  versions(): Array<{ nodeId: string; connected: boolean; agentVersion: string; protocolVersion: number; lastSeenAt: string; capabilities: string[] }> {
    return this.statuses().map((agent) => ({
      nodeId: agent.nodeId,
      connected: agent.connected,
      agentVersion: agent.agentVersion,
      protocolVersion: agent.protocolVersion,
      lastSeenAt: agent.lastSeenAt,
      capabilities: agent.capabilities,
    }));
  }

  stats() { return this.#tasks.stats(); }

  close(): void {
    this.#closed = true;
    this.#upgrades.close();
    this.#tasks.close();
  }

  pendingTasks(nodeId?: string) { return this.#tasks.pendingTasks(nodeId); }

  batchUpgradeStatus() { return this.#upgrades.batch; }
  previousBatchUpgrades() { return this.#upgrades.previous; }
  singleUpgradeStatus() { return this.#upgrades.single; }
  upgradeWarning() { return this.#upgrades.history.warning; }
  upgradeCheckpoint() { return this.#upgrades.history.checkpoint(); }
  beginSingleUpgrade() { return this.#upgrades.beginSingle(); }
  endSingleUpgrade() { this.#upgrades.endSingle(); }
  singleUpgrade(input: AgentBatchUpgradeInput) { return this.#upgrades.singleUpgrade(input); }
  startBatchUpgrade(inputs: AgentBatchUpgradeInput[], targetVersion?: string) {
    return this.#upgrades.startBatch(inputs, targetVersion);
  }

  cancel(taskId: string, code?: string, message?: string): boolean {
    return this.#tasks.cancel(taskId, code, message);
  }

  async poll(nodeId: string, token: string, waitMs = 25_000, signal?: AbortSignal, deliveryAck = false): Promise<AgentTask | null> {
    const owner = this.#requireCredential(nodeId, token);
    const current = this.#agents.get(nodeId);
    // The public protocol requires registration. Embedded legacy callers
    // can poll directly, but only with the durably selected credential.
    if (current ? this.#owners.get(nodeId) !== owner : !this.#credentials.isActive(nodeId, owner)) {
      fail(409, "该节点由其他安装实例管理", "AGENT_REGISTRATION_REPLACED");
    }
    this.#touch(nodeId, owner);
    const supportsAck = deliveryAck && !!current?.capabilities.includes(DELIVERY_ACK_CAPABILITY);
    return this.#tasks.poll(nodeId, owner, waitMs, signal, supportsAck);
  }

  requeue(task: AgentTask): void { this.#tasks.requeue(task); }

  dispatch(
    nodeId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 120_000,
    options: DispatchOptions = {},
  ): Promise<AgentTaskResult> {
    const reject = (code: string, stderr: string): Promise<AgentTaskResult> =>
      Promise.resolve({ nodeId, taskId: "", ok: false, stdout: "", stderr, code });
    if (this.#closed) return reject("CONTROLLER_STOPPING", "主控正在关闭");
    if (options.signal?.aborted) return reject("TASK_CANCELLED", "Agent 任务已取消");
    if (!AGENT_METHODS.has(method)) return reject("METHOD_NOT_ALLOWED", "不支持的 Agent 方法");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 600_000) {
      return reject("INVALID_TIMEOUT", "Agent 任务超时设置不合法");
    }
    if (this.#isRestarting(nodeId)) return reject("AGENT_RESTARTING", "Agent 升级后正在重启，等待重新注册");
    if (isBackgroundMethod(method) && !this.status(nodeId)?.connected) return reject("AGENT_OFFLINE", "Agent 当前未连接");

    // Queue the exact wire representation that was checked. Neither a caller
    // mutating its draft nor a second toJSON call can change reviewed work.
    let snapshot: Record<string, unknown>;
    let parameterBytes: number;
    try {
      const serialized = JSON.stringify(params, (_key, value: unknown) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Non-finite task parameter");
        return value;
      });
      parameterBytes = Buffer.byteLength(serialized);
      if (parameterBytes > MAX_TASK_PARAMETER_BYTES) return reject("TASK_TOO_LARGE", "Agent 任务参数过大");
      snapshot = JSON.parse(serialized);
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return reject("INVALID_TASK", "Agent 任务参数必须是对象");
    } catch {
      return reject("INVALID_TASK", "Agent 任务参数不可序列化");
    }
    const agent = this.#agents.get(nodeId);
    const reason = agent && incompatibleTask(agent, method, parameterBytes);
    if (reason) return reject("AGENT_UPGRADE_REQUIRED", reason);

    const now = Date.now();
    const task: AgentTask = {
      taskId: this.#makeId("agent_task"), nodeId, method, params: snapshot,
      createdAt: new Date(now).toISOString(), deadlineAt: new Date(now + timeoutMs).toISOString(),
    };
    if (!AGENT_ID.test(task.taskId)) return reject("INVALID_TASK", "Agent 任务 ID 不合法");
    const enqueue = () => {
      if (method === "agent.self_upgrade" && this.#agents.get(nodeId) !== agent) {
        return reject("AGENT_REGISTRATION_CHANGED", "Agent 已重新注册，请核对版本和架构后重新升级");
      }
      if (method === "agent.self_upgrade") options.upgradeQueued?.(task.taskId);
      return this.#tasks.enqueue(task, parameterBytes, options.signal, options.exclusive, this.#owners.get(nodeId));
    };
    return method === "agent.self_upgrade" && this.#withUpgradeLock
      ? this.#withUpgradeLock(nodeId, enqueue)
      : enqueue();
  }

  result(input: AgentTaskResult, token: string, deliveryId?: string): boolean {
    const owner = this.#requireCredential(input.nodeId, token);
    const { accepted, task } = this.#tasks.complete(input, owner, deliveryId);
    if (!task) return accepted;
    if (input.ok && task.method === "agent.self_upgrade") {
      this.#restarting.set(input.nodeId, Date.now());
      this.#upgrades.replaced(input.nodeId, task.taskId);
    }
    logger.info("收到 Agent 任务结果", { nodeId: input.nodeId, taskId: input.taskId, ok: input.ok, code: input.code === undefined ? null : String(input.code) });
    return accepted;
  }
}
