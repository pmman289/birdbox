import { randomUUID } from "node:crypto";

import type { AgentBatchUpgradeItem, AgentBatchUpgradeJob } from "../packages/contracts/src/api.js";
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
  /** State-changing tasks are never delivered concurrently for the same node. */
  exclusive?: boolean;
}

export interface AgentBatchUpgradeInput {
  nodeId: string;
  params: Record<string, unknown>;
  /** Precomputed reason to skip without dispatching an upgrade task. */
  skipReason?: string;
  isCurrent?: () => boolean;
}

// A task result may be up to 20 MiB. Batch history only exposes the version
// returned by self_upgrade and bounded diagnostics, even for a legacy Agent.
function upgradeResult(result: AgentTaskResult) {
  const payload = result.result as { version?: unknown } | null;
  const version = typeof payload?.version === "string" ? payload.version.slice(0, 80) : undefined;
  return {
    taskId: result.taskId, nodeId: result.nodeId, ok: result.ok,
    stdout: result.stdout.slice(0, 4096), stderr: result.stderr.slice(0, 4096),
    code: typeof result.code === "string" ? result.code.slice(0, 128) : result.code,
    ...(version === undefined ? {} : { result: { version } }),
  };
}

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
  #batchUpgradeJob: AgentBatchUpgradeJob | null = null;
  #singleUpgradeRunning = false;
  #closed = false;

  constructor(options: AgentBrokerOptions) {
    this.#credentials = new AgentCredentials(options.database, id => this.#disconnect(id));
    this.#withUpgradeLock = options.withUpgradeLock;
    this.#withHandoverLock = options.withHandoverLock;
    this.#makeId = options.makeId ?? ((prefix) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`);
    this.#onEvent = options.onEvent ?? (() => undefined);
  }

  initialize(): Promise<void> { return this.#credentials.initialize(); }

  provisionNode<T>(nodeId: string, commit: (...changes: StateReplacement[]) => Promise<T>) {
    return this.#credentials.provisionNode(nodeId, commit);
  }

  issueToken(nodeId: string, options?: { preserveExisting?: boolean }) {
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
  currentRegistration(nodeId: string) {
    const registration = this.#agents.get(nodeId);
    const status = this.status(nodeId);
    if (!registration || !status?.connected) return null;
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
    this.#tasks.close();
  }

  pendingTasks(nodeId?: string) { return this.#tasks.pendingTasks(nodeId); }

  batchUpgradeStatus(): AgentBatchUpgradeJob | null {
    const job = this.#batchUpgradeJob;
    if (!job) return null;
    return {
      ...job,
      items: structuredClone(job.items),
    };
  }

  beginSingleUpgrade(): boolean {
    if (this.#closed || this.#singleUpgradeRunning || this.#batchUpgradeJob?.status === "running") return false;
    this.#singleUpgradeRunning = true;
    return true;
  }

  endSingleUpgrade(): void {
    this.#singleUpgradeRunning = false;
  }

  startBatchUpgrade(inputs: AgentBatchUpgradeInput[]): AgentBatchUpgradeJob {
    if (this.#closed) fail(503, "主控正在关闭", "CONTROLLER_STOPPING");
    if (this.#batchUpgradeJob?.status === "running" || this.#singleUpgradeRunning) {
      const error = new Error("已有 Agent 批量升级任务正在执行") as Error & { code?: string };
      error.code = "BATCH_UPGRADE_RUNNING";
      throw error;
    }
    const now = new Date().toISOString();
    const items: AgentBatchUpgradeItem[] = inputs.map(({ nodeId }) => ({
      nodeId,
      status: "pending",
      startedAt: null,
      finishedAt: null,
      error: null,
    }));
    this.#batchUpgradeJob = {
      id: this.#makeId("agent_batch_upgrade"),
      status: "running",
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      currentNodeId: null,
      items,
    };
    void this.#runBatchUpgrade(inputs, this.#batchUpgradeJob);
    return this.batchUpgradeStatus()!;
  }

  async #runBatchUpgrade(inputs: AgentBatchUpgradeInput[], job: AgentBatchUpgradeJob): Promise<void> {
    job.startedAt = new Date().toISOString();
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index]!;
      const item = job.items[index]!;
      job.currentNodeId = input.nodeId;
      const skipReason = input.skipReason
        ?? (!this.status(input.nodeId)?.connected ? "Agent 当前未连接" : undefined)
        ?? (input.isCurrent && !input.isCurrent() ? "排队期间 Agent 已重新注册，请核对版本和架构后重新升级" : undefined);
      if (skipReason) {
        item.status = "skipped";
        item.error = skipReason;
        item.finishedAt = new Date().toISOString();
        continue;
      }
      item.status = "running";
      item.startedAt = new Date().toISOString();
      try {
        const result = await this.dispatch(input.nodeId, "agent.self_upgrade", input.params, 10 * 60 * 1000);
        item.result = upgradeResult(result);
        if (result.ok) item.status = "success";
        else {
          item.status = "failed";
          const detail = item.result.stderr || item.result.stdout || item.result.code;
          item.error = detail ? String(detail) : "Agent 升级失败";
          if (result.code === "AGENT_TIMEOUT") {
            for (let remaining = index + 1; remaining < job.items.length; remaining += 1) {
              const pending = job.items[remaining]!;
              pending.status = "skipped";
              pending.error = "前一节点升级超时，已暂停后续任务以避免并发下载";
              pending.finishedAt = new Date().toISOString();
            }
            break;
          }
        }
      } catch (error) {
        item.status = "failed";
        item.error = error instanceof Error ? error.message : "Agent 升级失败";
      } finally {
        item.finishedAt = new Date().toISOString();
      }
    }
    job.currentNodeId = null;
    job.status = "completed";
    job.finishedAt = new Date().toISOString();
    const failed = job.items.filter((item) => item.status === "failed").length;
    const skipped = job.items.filter((item) => item.status === "skipped").length;
    this.#onEvent(failed ? "error" : skipped ? "warning" : "success", `Agent 批量升级任务 ${job.id} 已完成：成功 ${job.items.length - failed - skipped}，失败 ${failed}，跳过 ${skipped}`);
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
    if (input.ok && task.method === "agent.self_upgrade") this.#restarting.set(input.nodeId, Date.now());
    logger.info("收到 Agent 任务结果", { nodeId: input.nodeId, taskId: input.taskId, ok: input.ok, code: input.code === undefined ? null : String(input.code) });
    return accepted;
  }
}
