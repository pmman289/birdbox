import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { AgentBatchUpgradeItem, AgentBatchUpgradeJob } from "../packages/contracts/src/api.js";
import type { WithNodeLock } from "./deployment-coordinator.js";
import type { StateDatabase, StateReplacement } from "./database.js";
import { AGENT_METHODS, AGENT_PROTOCOL_VERSION, type AgentRegistration, type AgentTask, type AgentTaskResult } from "./agent-protocol.js";
import { AgentTaskQueue, isBackgroundMethod } from "./agent-task-queue.js";
import { logger } from "./logger.js";
import { fail } from "./errors.js";

export interface AgentBrokerOptions {
  database: StateDatabase;
  withUpgradeLock?: WithNodeLock;
  makeId?: (prefix: string) => string;
  onEvent?: (level: string, message: string, nodeId?: string | null) => void;
}

interface CredentialRecord { nodeId: string; tokenHash: string; additionalTokenHashes?: string[]; createdAt: string; revokedAt: string | null; }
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

const CREDENTIALS_KEY = "agent_credentials";
const MAX_TASK_PARAMETER_BYTES = 16 * 1024 * 1024;

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class AgentBroker {
  readonly #database: StateDatabase;
  readonly #withUpgradeLock?: WithNodeLock;
  readonly #makeId: (prefix: string) => string;
  readonly #onEvent: (level: string, message: string, nodeId?: string | null) => void;
  readonly #credentials = new Map<string, CredentialRecord>();
  readonly #uncertainCredentials = new Set<string>();
  readonly #removed = new Set<string>();
  readonly #agents = new Map<string, AgentState>();
  readonly #tasks = new AgentTaskQueue();
  /** Nodes whose binary was replaced and are expected to re-register shortly. */
  readonly #restarting = new Map<string, number>();
  #batchUpgradeJob: AgentBatchUpgradeJob | null = null;
  #singleUpgradeRunning = false;
  #credentialWrites: Promise<void> = Promise.resolve();

  constructor(options: AgentBrokerOptions) {
    this.#database = options.database;
    this.#withUpgradeLock = options.withUpgradeLock;
    this.#makeId = options.makeId ?? ((prefix) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`);
    this.#onEvent = options.onEvent ?? (() => undefined);
  }

  async initialize(): Promise<void> {
    const state = await this.#database.readState<CredentialRecord[]>(CREDENTIALS_KEY);
    const records = Array.isArray(state?.value) ? state.value : [];
    for (const record of records) {
      if (record && typeof record.nodeId === "string" && typeof record.tokenHash === "string") this.#credentials.set(record.nodeId, record);
    }
    if (!state) await this.#database.createState(CREDENTIALS_KEY, []);
  }

  #writeCredential<T>(nodeId: string, operation: () => Promise<T>): Promise<T> {
    const write = this.#credentialWrites.then(async () => {
      // A later reinstall must not bring back a credential that a prior
      // unacknowledged rotation or revocation might have invalidated.
      if (this.#uncertainCredentials.has(nodeId)) {
        const stored = await this.#readCredential(nodeId);
        if (stored) this.#credentials.set(nodeId, stored);
        this.#uncertainCredentials.delete(nodeId);
      }
      return operation();
    });
    // Do not keep a returned token, inventory, or rejection in the queue.
    this.#credentialWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  async #readCredential(nodeId: string) {
    const state = await this.#database.readState<CredentialRecord[]>(CREDENTIALS_KEY, { waitForWriter: true });
    if (!state) fail(503, "Agent 凭据尚未初始化");
    return state.value.find(item => item.nodeId === nodeId);
  }

  #invalidateCredential(nodeId: string): void {
    this.#credentials.delete(nodeId);
    this.#uncertainCredentials.add(nodeId);
    this.#disconnect(nodeId);
  }

  async #persistCredential(record: CredentialRecord): Promise<void> {
    const { nodeId } = record;
    let prepared = false;
    try {
      await this.#database.mutateState<CredentialRecord[], void>(CREDENTIALS_KEY, [], current => {
        prepared = true;
        return { value: [...current.filter(item => item.nodeId !== nodeId), record] };
      });
    } catch (error) {
      if (!prepared) throw error;
      let stored;
      try {
        stored = await this.#readCredential(nodeId);
      } catch {
        this.#invalidateCredential(nodeId);
        fail(503, "暂时无法确认 Agent 凭据是否已更新，请在数据库恢复后重试", "COMMIT_OUTCOME_UNKNOWN");
      }
      if (!isDeepStrictEqual(stored, record)) throw error;
    }
    this.#credentials.set(nodeId, record);
  }

  #disconnect(nodeId: string): void {
    this.#agents.delete(nodeId);
    this.#restarting.delete(nodeId);
    this.#tasks.disconnect(nodeId, "AGENT_CREDENTIAL_CHANGED", "Agent 凭据已变更，请重新注册");
  }

  #newCredential(nodeId: string) {
    if (this.#removed.has(nodeId)) fail(503, "节点删除尚未完成，凭据正在撤销", "DEPLOYMENT_RECOVERY_PENDING");
    const token = randomBytes(32).toString("base64url");
    const record: CredentialRecord = { nodeId, tokenHash: hashToken(token), createdAt: new Date().toISOString(), revokedAt: null };
    return { token, record };
  }

  /** A node added without an earlier setup receives its first credential in
   * the inventory transaction. Keep setup/reinstall credentials unchanged. */
  async provisionNode<T>(
    nodeId: string, commit: (...changes: StateReplacement[]) => Promise<T>,
  ): Promise<{ state: T; agentToken?: string }> {
    return this.#writeCredential(nodeId, async () => {
      if (this.hasCredential(nodeId)) return { state: await commit() };
      const { token, record } = this.#newCredential(nodeId);
      const current = await this.#database.readState<CredentialRecord[]>(CREDENTIALS_KEY);
      if (!current) fail(503, "Agent 凭据尚未初始化");
      let state: T;
      try {
        state = await commit({
          key: CREDENTIALS_KEY, expectedRevision: current.revision,
          value: [...current.value.filter(item => item.nodeId !== nodeId), record],
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "COMMIT_OUTCOME_UNKNOWN") this.#invalidateCredential(nodeId);
        throw error;
      }
      this.#credentials.set(nodeId, record);
      return { state, agentToken: token };
    });
  }

  async issueToken(nodeId: string, { preserveExisting = false }: { preserveExisting?: boolean } = {}): Promise<string> {
    return this.#writeCredential(nodeId, async () => {
      const { token, record } = this.#newCredential(nodeId);
      const previous = this.#credentials.get(nodeId);
      const next = preserveExisting && previous && !previous.revokedAt
        ? { ...previous, additionalTokenHashes: [...(previous.additionalTokenHashes ?? []), record.tokenHash] }
        : record;
      await this.#persistCredential(next);
      if (!preserveExisting) this.#disconnect(nodeId);
      return token;
    });
  }

  hasCredential(nodeId: string): boolean {
    return !this.#removed.has(nodeId) && this.#credentials.get(nodeId)?.revokedAt === null;
  }

  /** Once removal is committed, fail closed even if the credentials table
   * is unavailable. Normal rotation failures must preserve live access. */
  blockRemovedNode(nodeId: string): void {
    this.#removed.add(nodeId);
    this.#disconnect(nodeId);
  }

  async revokeRemovedNode(nodeId: string): Promise<void> {
    this.blockRemovedNode(nodeId);
    await this.revoke(nodeId);
    this.#removed.delete(nodeId);
  }

  async rotateToken(nodeId: string): Promise<string> { return this.issueToken(nodeId); }

  async revoke(nodeId: string): Promise<void> {
    await this.#writeCredential(nodeId, async () => {
      const record = this.#credentials.get(nodeId);
      if (!record) return;
      const revoked = { ...record, revokedAt: new Date().toISOString() };
      await this.#persistCredential(revoked);
      this.#disconnect(nodeId);
    });
    logger.info("已撤销 Agent 凭据", { nodeId });
  }

  authenticate(nodeId: string, token: string): boolean {
    if (!nodeId || this.#removed.has(nodeId) || typeof token !== "string" || token.length < 20) return false;
    const record = this.#credentials.get(nodeId);
    const hash = hashToken(token);
    return Boolean(record && !record.revokedAt && [record.tokenHash, ...(record.additionalTokenHashes ?? [])].some((item) => sameHash(item, hash)));
  }

  async register(input: AgentRegistration): Promise<{ heartbeatIntervalSeconds: number; protocolVersion: number }> {
    if (this.#uncertainCredentials.has(input.nodeId)) {
      try {
        await this.#writeCredential(input.nodeId, async () => undefined);
      } catch {
        throw new Error("Agent 凭据暂时无法确认");
      }
    }
    if (!this.authenticate(input.nodeId, input.token)) throw new Error("Agent 凭据无效或已撤销");
    if (input.protocolVersion !== AGENT_PROTOCOL_VERSION) throw new Error("Agent 协议版本不兼容");
    const now = new Date().toISOString();
    this.#restarting.delete(input.nodeId);
    const previous = this.#agents.get(input.nodeId);
    this.#agents.set(input.nodeId, {
      nodeId: input.nodeId,
      connected: true,
      registeredAt: previous?.registeredAt ?? now,
      lastSeenAt: now,
      agentVersion: String(input.agentVersion || "unknown").slice(0, 80),
      protocolVersion: input.protocolVersion,
      capabilities: Array.isArray(input.capabilities) ? input.capabilities.slice(0, 100).map(value => String(value).slice(0, 128)) : [],
      platform: input.platform ? String(input.platform).slice(0, 80) : null,
      architecture: input.architecture ? String(input.architecture).slice(0, 80) : null,
      hostname: input.hostname ? String(input.hostname).slice(0, 255) : null,
    });
    if (previous) this.#tasks.registrationChanged(input.nodeId);
    if (!previous || previous.agentVersion !== String(input.agentVersion || "unknown").slice(0, 80)) {
      logger.info("Agent 已注册", { nodeId: input.nodeId, version: String(input.agentVersion || "unknown").slice(0, 80) });
      this.#onEvent("success", `Agent ${input.nodeId} 已注册`, input.nodeId);
    }
    return { heartbeatIntervalSeconds: 15, protocolVersion: AGENT_PROTOCOL_VERSION };
  }

  heartbeat(nodeId: string, token: string, taskId?: string): { cancelled?: boolean } {
    if (!this.authenticate(nodeId, token)) throw new Error("Agent 凭据无效或已撤销");
    const state = this.#agents.get(nodeId);
    if (state) { state.connected = true; state.lastSeenAt = new Date().toISOString(); }
    return taskId ? { cancelled: !this.#tasks.delivered(nodeId, taskId) } : {};
  }

  status(nodeId: string): AgentState | null {
    const item = this.#agents.get(nodeId);
    if (!item) return null;
    const connected = !this.#isRestarting(nodeId) && Date.now() - Date.parse(item.lastSeenAt) < 45_000;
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

  close(): void { this.#tasks.close(); }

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
    if (this.#singleUpgradeRunning || this.#batchUpgradeJob?.status === "running") return false;
    this.#singleUpgradeRunning = true;
    return true;
  }

  endSingleUpgrade(): void {
    this.#singleUpgradeRunning = false;
  }

  startBatchUpgrade(inputs: AgentBatchUpgradeInput[]): AgentBatchUpgradeJob {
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

  async poll(nodeId: string, token: string, waitMs = 25_000, signal?: AbortSignal): Promise<AgentTask | null> {
    this.heartbeat(nodeId, token);
    return this.#tasks.poll(nodeId, waitMs, signal);
  }

  requeue(task: AgentTask): void { this.#tasks.requeue(task); }

  dispatch(
    nodeId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 120_000,
    options: DispatchOptions = {},
  ): Promise<AgentTaskResult> {
    if (options.signal?.aborted) {
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 任务已取消", code: "TASK_CANCELLED" });
    }
    if (!AGENT_METHODS.has(method)) {
      logger.warn("拒绝未知 Agent 方法", { nodeId, method });
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: `不支持的 Agent 方法：${method}`, code: "METHOD_NOT_ALLOWED" });
    }
    if (this.#isRestarting(nodeId)) {
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 升级后正在重启，等待重新注册", code: "AGENT_RESTARTING" });
    }
    if (isBackgroundMethod(method) && !this.status(nodeId)?.connected) {
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 当前未连接", code: "AGENT_OFFLINE" });
    }
    let serializedParams: string;
    try { serializedParams = JSON.stringify(params); } catch { return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 任务参数不可序列化", code: "INVALID_TASK" }); }
    const parameterBytes = Buffer.byteLength(serializedParams, "utf8");
    if (parameterBytes > MAX_TASK_PARAMETER_BYTES) {
      logger.warn("拒绝过大的 Agent 任务参数", { nodeId, method });
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 任务参数过大", code: "TASK_TOO_LARGE" });
    }
    const agent = this.#agents.get(nodeId);
    // Old Agents may predate capability reporting entirely. Only reject when
    // the Agent supplied a non-empty capability set that definitely omits the
    // requested method; an empty list remains compatible with legacy nodes.
    if (agent && agent.capabilities.length > 0 && !agent.capabilities.includes(method)) {
      logger.warn("Agent 未声明所需能力", { nodeId, method, version: agent.agentVersion });
      return Promise.resolve({
        taskId: "", nodeId, ok: false, stdout: "", stderr: `当前 Agent 版本（${agent.agentVersion}）不支持 ${method}，请先升级 Agent`, code: "AGENT_UPGRADE_REQUIRED",
      });
    }
    if (parameterBytes > 1_900_000 && agent && !agent.capabilities.includes("task.large_payload")) {
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: `当前 Agent 版本（${agent.agentVersion}）无法接收超过 2 MiB 的配置，请先升级 Agent`, code: "AGENT_UPGRADE_REQUIRED" });
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 10 * 60 * 1000) {
      logger.warn("拒绝不合法的 Agent 任务超时设置", { nodeId, method, timeoutMs });
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 任务超时设置不合法", code: "INVALID_TIMEOUT" });
    }
    const now = Date.now();
    const task: AgentTask = { taskId: this.#makeId("agent_task"), nodeId, method, params, createdAt: new Date(now).toISOString(), deadlineAt: new Date(now + timeoutMs).toISOString() };
    const enqueue = () => {
      if (method === "agent.self_upgrade" && this.#agents.get(nodeId) !== agent) {
        return Promise.resolve({
          nodeId, taskId: task.taskId, ok: false, stdout: "", stderr: "Agent 已重新注册，请核对版本和架构后重新升级", code: "AGENT_REGISTRATION_CHANGED",
        });
      }
      return this.#tasks.enqueue(task, timeoutMs, options.signal, options.exclusive);
    };
    return method === "agent.self_upgrade" && this.#withUpgradeLock
      ? this.#withUpgradeLock(nodeId, enqueue)
      : enqueue();
  }

  result(input: AgentTaskResult, token: string): void {
    if (!this.authenticate(input.nodeId, token)) throw new Error("Agent 凭据无效或已撤销");
    const task = this.#tasks.complete(input);
    if (!task) return;
    if (input.ok && task.method === "agent.self_upgrade") this.#restarting.set(input.nodeId, Date.now());
    logger.info("收到 Agent 任务结果", { nodeId: input.nodeId, taskId: input.taskId, ok: input.ok, code: input.code === undefined ? null : String(input.code) });
  }
}
