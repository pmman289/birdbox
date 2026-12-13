import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { StateDatabase } from "./database.js";
import { AGENT_METHODS, AGENT_PROTOCOL_VERSION, type AgentRegistration, type AgentTask, type AgentTaskResult } from "./agent-protocol.js";
import { logger } from "./logger.js";

export interface AgentBrokerOptions {
  database: StateDatabase;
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
type PollWaiter = (task: AgentTask | null) => void;

interface PendingTask {
  task: AgentTask;
  resolve: (result: AgentTaskResult) => void;
  timer: NodeJS.Timeout;
  /** Serializes state-changing tasks for one node without blocking reads. */
  exclusive: boolean;
  /** Present until the controller hands the task to an Agent long-poll. */
  waiter?: PollWaiter;
  /** Null while queued; set when an Agent poll takes the task. */
  deliveredAt: string | null;
}

interface DispatchOptions {
  signal?: AbortSignal;
  /** State-changing tasks are never delivered concurrently for the same node. */
  exclusive?: boolean;
}

interface ExpiredTask {
  nodeId: string;
  method: string;
  expiresAt: number;
}

export interface AgentBatchUpgradeInput {
  nodeId: string;
  params: Record<string, unknown>;
  /** Precomputed reason to skip without dispatching an upgrade task. */
  skipReason?: string;
}

export interface AgentBatchUpgradeItem {
  nodeId: string;
  status: "pending" | "running" | "success" | "failed" | "skipped";
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  result?: AgentTaskResult;
}

export interface AgentBatchUpgradeJob {
  id: string;
  status: "running" | "completed";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  currentNodeId: string | null;
  items: AgentBatchUpgradeItem[];
}

const CREDENTIALS_KEY = "agent_credentials";
const MAX_TASKS_PER_NODE = 32;
// Runtime/status reads are best-effort. They must not be allowed to occupy an
// entire node queue while configuration and recovery operations are waiting.
const MAX_BACKGROUND_TASKS_PER_NODE = 8;
const MAX_TASK_PARAMETER_BYTES = 16 * 1024 * 1024;

const BACKGROUND_METHODS = new Set([
  "system.info",
  "system.interfaces",
  "network.ip_rules.inspect",
  "bird.inspect",
  "bird.protocol",
  "bird.routes",
  "bird.ospf",
  "bird.access",
]);

function taskPriority(method: string): number {
  return BACKGROUND_METHODS.has(method) ? 10 : 0;
}

function isBackgroundMethod(method: string): boolean {
  return BACKGROUND_METHODS.has(method);
}

function isExclusiveMethod(method: string): boolean {
  return !isBackgroundMethod(method);
}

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
  readonly #makeId: (prefix: string) => string;
  readonly #onEvent: (level: string, message: string, nodeId?: string | null) => void;
  readonly #credentials = new Map<string, CredentialRecord>();
  readonly #agents = new Map<string, AgentState>();
  readonly #queues = new Map<string, AgentTask[]>();
  readonly #waiters = new Map<string, PollWaiter[]>();
  readonly #pending = new Map<string, PendingTask>();
  /** Short-lived tombstones make late Agent acknowledgements harmless. */
  readonly #expired = new Map<string, ExpiredTask>();
  readonly #taskEvents = new Map<string, number>();
  /** Nodes whose binary was replaced and are expected to re-register shortly. */
  readonly #restarting = new Map<string, number>();
  #batchUpgradeJob: AgentBatchUpgradeJob | null = null;
  #singleUpgradeRunning = false;
  #credentialWrites: Promise<unknown> = Promise.resolve();

  constructor(options: AgentBrokerOptions) {
    this.#database = options.database;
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

  #writeCredential(operation: () => Promise<void>): Promise<void> {
    const write = this.#credentialWrites.catch(() => undefined).then(operation);
    this.#credentialWrites = write;
    return write;
  }

  #disconnect(nodeId: string): void {
    this.#agents.delete(nodeId);
    this.#queues.delete(nodeId);
    const waiters = this.#waiters.get(nodeId) ?? [];
    this.#waiters.delete(nodeId);
    for (const waiter of waiters) waiter(null);
    for (const pending of [...this.#pending.values()]) {
      if (pending.task.nodeId === nodeId) {
        this.#resolveDroppedTask(pending.task, "AGENT_CREDENTIAL_CHANGED", "Agent 凭据已变更，请重新注册");
      }
    }
  }

  async issueToken(nodeId: string, { preserveExisting = false }: { preserveExisting?: boolean } = {}): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    const record: CredentialRecord = { nodeId, tokenHash: hashToken(token), createdAt: new Date().toISOString(), revokedAt: null };
    await this.#writeCredential(async () => {
      const previous = this.#credentials.get(nodeId);
      const next = preserveExisting && previous && !previous.revokedAt
        ? { ...previous, additionalTokenHashes: [...(previous.additionalTokenHashes ?? []), record.tokenHash] }
        : record;
      await this.#database.mutateState<CredentialRecord[], void>(CREDENTIALS_KEY, [], (current) => ({
        value: [...current.filter((item) => item.nodeId !== nodeId), next],
      }));
      this.#credentials.set(nodeId, next);
      if (!preserveExisting) this.#disconnect(nodeId);
    });
    return token;
  }

  hasCredential(nodeId: string): boolean { return Boolean(this.#credentials.get(nodeId)?.revokedAt === null); }

  async rotateToken(nodeId: string): Promise<string> { return this.issueToken(nodeId); }

  async revoke(nodeId: string): Promise<void> {
    await this.#writeCredential(async () => {
      const record = this.#credentials.get(nodeId);
      if (!record) return;
      const revoked = { ...record, revokedAt: new Date().toISOString() };
      await this.#database.mutateState<CredentialRecord[], void>(CREDENTIALS_KEY, [], (current) => ({
        value: [...current.filter((item) => item.nodeId !== nodeId), revoked],
      }));
      this.#credentials.set(nodeId, revoked);
      this.#disconnect(nodeId);
    });
    logger.info("已撤销 Agent 凭据", { nodeId });
  }

  authenticate(nodeId: string, token: string): boolean {
    if (!nodeId || typeof token !== "string" || token.length < 20) return false;
    const record = this.#credentials.get(nodeId);
    const hash = hashToken(token);
    return Boolean(record && !record.revokedAt && [record.tokenHash, ...(record.additionalTokenHashes ?? [])].some((item) => sameHash(item, hash)));
  }

  async register(input: AgentRegistration): Promise<{ heartbeatIntervalSeconds: number; protocolVersion: number }> {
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
      capabilities: Array.isArray(input.capabilities) ? input.capabilities.map(String).slice(0, 100) : [],
      platform: input.platform ? String(input.platform).slice(0, 80) : null,
      architecture: input.architecture ? String(input.architecture).slice(0, 80) : null,
      hostname: input.hostname ? String(input.hostname).slice(0, 255) : null,
    });
    if (!previous || previous.agentVersion !== String(input.agentVersion || "unknown").slice(0, 80)) {
      logger.info("Agent 已注册", { nodeId: input.nodeId, version: String(input.agentVersion || "unknown").slice(0, 80) });
      this.#onEvent("success", `Agent ${input.nodeId} 已注册`, input.nodeId);
    }
    return { heartbeatIntervalSeconds: 15, protocolVersion: AGENT_PROTOCOL_VERSION };
  }

  heartbeat(nodeId: string, token: string): void {
    if (!this.authenticate(nodeId, token)) throw new Error("Agent 凭据无效或已撤销");
    const state = this.#agents.get(nodeId);
    if (state) { state.connected = true; state.lastSeenAt = new Date().toISOString(); }
  }

  status(nodeId: string): AgentState | null {
    const item = this.#agents.get(nodeId);
    if (!item) return null;
    const restartingAt = this.#restarting.get(nodeId);
    if (restartingAt && Date.now() - restartingAt > 5 * 60_000) this.#restarting.delete(nodeId);
    const connected = !this.#restarting.has(nodeId) && Date.now() - Date.parse(item.lastSeenAt) < 45_000;
    return { ...item, connected, capabilities: [...item.capabilities] };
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

  #count(event: string, method?: string): void {
    const key = method ? `${event}|${method}` : event;
    this.#taskEvents.set(key, (this.#taskEvents.get(key) ?? 0) + 1);
  }

  stats(): { pending: number; queued: number; lateResults: number; timeouts: number; failures: number; byMethod: Record<string, { dispatched: number; completed: number; failed: number; timeout: number }> } {
    const methods = new Set<string>();
    for (const key of this.#taskEvents.keys()) {
      const [, method] = key.split("|");
      if (method) methods.add(method);
    }
    const byMethod = Object.fromEntries([...methods].map((method) => [method, {
      dispatched: this.#taskEvents.get(`dispatch|${method}`) ?? 0,
      completed: this.#taskEvents.get(`completed|${method}`) ?? 0,
      failed: this.#taskEvents.get(`failed|${method}`) ?? 0,
      timeout: this.#taskEvents.get(`timeout|${method}`) ?? 0,
    }]));
    return {
      pending: this.#pending.size,
      queued: [...this.#queues.values()].reduce((sum, queue) => sum + queue.length, 0),
      lateResults: this.#taskEvents.get("late_result") ?? 0,
      timeouts: this.#taskEvents.get("timeout") ?? 0,
      failures: this.#taskEvents.get("failed") ?? 0,
      byMethod,
    };
  }

  /** Bounded test/diagnostic view of queued task metadata; never includes params. */
  pendingTasks(nodeId?: string): Array<{ taskId: string; nodeId: string; method: string; delivered: boolean }> {
    return [...this.#pending.values()]
      .filter((pending) => !nodeId || pending.task.nodeId === nodeId)
      .map((pending) => ({ taskId: pending.task.taskId, nodeId: pending.task.nodeId, method: pending.task.method, delivered: Boolean(pending.deliveredAt) }));
  }

  batchUpgradeStatus(): AgentBatchUpgradeJob | null {
    const job = this.#batchUpgradeJob;
    if (!job) return null;
    return {
      ...job,
      items: job.items.map((item) => ({
        ...item,
        // Upgrade output is diagnostic only. Keep polling responses bounded even
        // if an Agent returns a very large stdout/stderr payload.
        result: item.result ? {
          ...item.result,
          stdout: String(item.result.stdout ?? "").slice(0, 4096),
          stderr: String(item.result.stderr ?? "").slice(0, 4096),
        } : undefined,
      })),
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
      if (input.skipReason) {
        item.status = "skipped";
        item.error = input.skipReason;
        item.finishedAt = new Date().toISOString();
        continue;
      }
      if (!this.status(input.nodeId)?.connected) {
        item.status = "skipped";
        item.error = "Agent 当前未连接";
        item.finishedAt = new Date().toISOString();
        continue;
      }
      item.status = "running";
      item.startedAt = new Date().toISOString();
      try {
        const result = await this.dispatch(input.nodeId, "agent.self_upgrade", input.params, 10 * 60 * 1000);
        item.result = result;
        if (result.ok) item.status = "success";
        else {
          item.status = "failed";
          const detail = result.stderr || result.stdout || result.code;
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

  #takeTask(nodeId: string): AgentTask | null {
    let queue = this.#queues.get(nodeId);
    if (!queue) return null;
    this.#pruneQueue(nodeId);
    queue = this.#queues.get(nodeId);
    if (!queue?.length) return null;
    const busy = this.#exclusivePending(nodeId);
    let index = 0;
    if (busy) {
      // A mutation owns the node's change slot. Status reads may still run, so
      // observability never has to wait for a slow deployment.
      if (isExclusiveMethod(busy.task.method)) {
        index = queue.findIndex((task) => isBackgroundMethod(task.method));
      } else {
        index = queue.findIndex((task) => isExclusiveMethod(task.method));
      }
      if (index < 0) index = 0;
    } else {
      // Prefer the first exclusive task; background work must not leapfrog it.
      index = queue.findIndex((task) => isExclusiveMethod(task.method));
      if (index < 0) index = 0;
    }
    const [task] = queue.splice(index, 1);
    if (queue.length) this.#queues.set(nodeId, queue);
    else this.#queues.delete(nodeId);
    if (task) {
      const pending = this.#pending.get(task.taskId);
      if (pending) pending.deliveredAt = new Date().toISOString();
    }
    return task ?? null;
  }

  #rememberExpired(task: AgentTask): void {
    const now = Date.now();
    for (const [taskId, entry] of this.#expired) if (entry.expiresAt <= now) this.#expired.delete(taskId);
    if (this.#expired.size >= 512) this.#expired.delete(this.#expired.keys().next().value!);
    this.#expired.set(task.taskId, { nodeId: task.nodeId, method: task.method, expiresAt: now + 10 * 60_000 });
  }

  #resolveDroppedTask(task: AgentTask, code: string, message: string): void {
    const pending = this.#pending.get(task.taskId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(task.taskId);
    this.#count("failed", task.method);
    this.#count("failed");
    pending.resolve({ taskId: task.taskId, nodeId: task.nodeId, ok: false, stdout: "", stderr: message, code });
    this.#wake(task.nodeId);
  }

  /** Cancel a queued or in-flight task exactly once. */
  cancel(taskId: string, code = "TASK_CANCELLED", message = "Agent 任务已取消"): boolean {
    let found = false;
    for (const [nodeId, queue] of this.#queues) {
      const retained = queue.filter((task) => task.taskId !== taskId);
      if (retained.length !== queue.length) {
        found = true;
        if (retained.length) this.#queues.set(nodeId, retained);
        else this.#queues.delete(nodeId);
      }
    }
    const pending = this.#pending.get(taskId);
    if (pending) {
      found = true;
      // A task already assigned to a poll waiter is still pending. Dropping it
      // here prevents a timed-out caller from receiving a late result as if it
      // were a fresh request.
      this.#rememberExpired(pending.task);
      this.#resolveDroppedTask(pending.task, code, message);
    }
    return found;
  }

  #exclusivePending(nodeId: string): PendingTask | null {
    for (const pending of this.#pending.values()) {
      if (pending.task.nodeId === nodeId && pending.exclusive && pending.deliveredAt) return pending;
    }
    return null;
  }

  /** Wake a waiting poll when a queued task becomes deliverable. */
  #wake(nodeId: string): void {
    const queue = this.#queues.get(nodeId);
    if (!queue?.length) return;
    const waiters = this.#waiters.get(nodeId) ?? [];
    if (!waiters.length) return;
    const task = this.#takeTask(nodeId);
    if (!task) return;
    const waiter = waiters.shift();
    if (waiters.length) this.#waiters.set(nodeId, waiters); else this.#waiters.delete(nodeId);
    waiter?.(task);
  }

  #pruneQueue(nodeId: string, now = Date.now()): void {
    const queue = this.#queues.get(nodeId);
    if (!queue?.length) return;
    const retained: AgentTask[] = [];
    for (const task of queue) {
      if (Date.parse(task.deadlineAt) <= now) {
        this.#resolveDroppedTask(task, "TASK_EXPIRED", "Agent 任务已过期");
      } else {
        retained.push(task);
      }
    }
    if (retained.length) this.#queues.set(nodeId, retained);
    else this.#queues.delete(nodeId);
  }

  #dropBackgroundTasks(nodeId: string, count: number): number {
    const queue = this.#queues.get(nodeId);
    if (!queue?.length || count <= 0) return 0;
    let dropped = 0;
    const retained: AgentTask[] = [];
    for (const task of queue) {
      if (dropped < count && isBackgroundMethod(task.method)) {
        dropped += 1;
        this.#resolveDroppedTask(task, "TASK_PREEMPTED", "后台 Agent 任务已让位给高优先级操作");
      } else {
        retained.push(task);
      }
    }
    if (retained.length) this.#queues.set(nodeId, retained);
    else this.#queues.delete(nodeId);
    return dropped;
  }

  async poll(nodeId: string, token: string, waitMs = 25_000, signal?: AbortSignal): Promise<AgentTask | null> {
    if (!this.authenticate(nodeId, token)) throw new Error("Agent 凭据无效或已撤销");
    if (signal?.aborted) return null;
    this.heartbeat(nodeId, token);
    const immediate = this.#takeTask(nodeId);
    if (immediate) return immediate;
    return new Promise((resolve) => {
      const waiters = this.#waiters.get(nodeId) ?? [];
      let settled = false;
      const waiter: PollWaiter = (task) => finish(task);
      const remove = (): void => {
        const current = this.#waiters.get(nodeId) ?? [];
        const index = current.indexOf(waiter);
        if (index >= 0) current.splice(index, 1);
        if (current.length) this.#waiters.set(nodeId, current); else this.#waiters.delete(nodeId);
      };
      const finish = (task: AgentTask | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(task);
      };
      const onAbort = (): void => { remove(); finish(null); };
      waiters.push(waiter);
      this.#waiters.set(nodeId, waiters);
      const timer = setTimeout(() => {
        remove(); finish(null);
      }, Math.max(250, Math.min(waitMs, 30_000)));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  requeue(task: AgentTask): void {
    const pending = this.#pending.get(task.taskId);
    if (!pending) return;
    pending.deliveredAt = null;
    const queue = this.#queues.get(task.nodeId) ?? [];
    this.#queues.set(task.nodeId, [task, ...queue].sort((left, right) => taskPriority(left.method) - taskPriority(right.method)));
    logger.warn("Agent 任务投递失败，已重新入队", { nodeId: task.nodeId, taskId: task.taskId, method: task.method });
    this.#wake(task.nodeId);
  }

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
    if (Buffer.byteLength(serializedParams, "utf8") > MAX_TASK_PARAMETER_BYTES) {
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
    if (Buffer.byteLength(serializedParams, "utf8") > 1_900_000 && agent && !agent.capabilities.includes("task.large_payload")) {
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: `当前 Agent 版本（${agent.agentVersion}）无法接收超过 2 MiB 的配置，请先升级 Agent`, code: "AGENT_UPGRADE_REQUIRED" });
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 10 * 60 * 1000) {
      logger.warn("拒绝不合法的 Agent 任务超时设置", { nodeId, method, timeoutMs });
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 任务超时设置不合法", code: "INVALID_TIMEOUT" });
    }
    this.#pruneQueue(nodeId);
    const queue = this.#queues.get(nodeId) ?? [];
    const pendingForNode = [...this.#pending.values()].filter((item) => item.task.nodeId === nodeId).length;
    const backgroundQueued = queue.reduce((count, task) => count + (isBackgroundMethod(task.method) ? 1 : 0), 0);
    const backgroundPending = [...this.#pending.values()]
      .filter((item) => item.task.nodeId === nodeId && isBackgroundMethod(item.task.method)).length;
    if (isBackgroundMethod(method) && backgroundPending >= MAX_BACKGROUND_TASKS_PER_NODE) {
      logger.info("丢弃过量后台 Agent 任务", { nodeId, method, queued: queue.length, backgroundQueued, backgroundPending });
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "后台状态查询已在队列中", code: "TASK_DEDUPED" });
    }
    if (pendingForNode >= MAX_TASKS_PER_NODE && !isBackgroundMethod(method)) {
      this.#dropBackgroundTasks(nodeId, pendingForNode - MAX_TASKS_PER_NODE + 1);
    }
    const currentQueue = this.#queues.get(nodeId) ?? [];
    const currentPending = [...this.#pending.values()].filter((item) => item.task.nodeId === nodeId).length;
    if (currentPending >= MAX_TASKS_PER_NODE) {
      logger.warn("Agent 任务队列已满", { nodeId, method, queued: currentQueue.length, pending: currentPending });
      return Promise.resolve({ taskId: "", nodeId, ok: false, stdout: "", stderr: "Agent 任务队列已满", code: "TASK_QUEUE_FULL" });
    }
    const now = Date.now();
    const task: AgentTask = { taskId: this.#makeId("agent_task"), nodeId, method, params, createdAt: new Date(now).toISOString(), deadlineAt: new Date(now + timeoutMs).toISOString() };
    const exclusive = options.exclusive ?? isExclusiveMethod(method);
    // Exclusive tasks are always queued. A poll draining the queue gets the
    // task and atomically marks it delivered, so an Agent can never observe
    // two mutating operations for the same node at once.
    const waiter = exclusive ? undefined : this.#waiters.get(nodeId)?.shift();
    let deliveredAt: string | null = waiter ? new Date(now).toISOString() : null;
    const taskPromise = new Promise<AgentTaskResult>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(task.taskId);
        this.#rememberExpired(task);
        this.#count("timeout", method);
        logger.warn("Agent 任务超时", { nodeId, method, taskId: task.taskId, timeoutMs });
        resolve({ taskId: task.taskId, nodeId, ok: false, stdout: "", stderr: "Agent 任务超时", code: "AGENT_TIMEOUT" });
        this.#wake(nodeId);
      }, timeoutMs);
      timer.unref();
      this.#pending.set(task.taskId, { task, resolve, timer, exclusive, waiter, deliveredAt });
      this.#count("dispatch", method);
    });
    // The pending record is mutable through the map; keep this helper in sync.
    const markDelivered = (): void => {
      deliveredAt = new Date().toISOString();
      const pending = this.#pending.get(task.taskId);
      if (pending) pending.deliveredAt = deliveredAt;
    };
    const onAbort = (): void => {
      this.cancel(task.taskId, "TASK_CANCELLED", "Agent 任务已取消");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const clearAbort = (): void => options.signal?.removeEventListener("abort", onAbort);
    taskPromise.then(clearAbort, clearAbort);
    if (waiter) {
      if (!this.#waiters.get(nodeId)?.length) this.#waiters.delete(nodeId);
      markDelivered();
      waiter(task);
    } else {
      const nextQueue = [...(this.#queues.get(nodeId) ?? []), task]
        .sort((left, right) => taskPriority(left.method) - taskPriority(right.method));
      this.#queues.set(nodeId, nextQueue);
      this.#wake(nodeId);
    }
    return taskPromise;
  }

  result(input: AgentTaskResult, token: string): void {
    if (!this.authenticate(input.nodeId, token)) throw new Error("Agent 凭据无效或已撤销");
    const pending = this.#pending.get(input.taskId);
    if (!pending || pending.task.nodeId !== input.nodeId) {
      const expired = this.#expired.get(input.taskId);
      if (expired && expired.nodeId === input.nodeId) {
        this.#count("late_result");
        logger.info("收到超时任务的迟到结果", {
          nodeId: input.nodeId,
          taskId: input.taskId,
          method: expired.method,
          ok: input.ok,
          code: input.code === undefined ? null : String(input.code),
        });
        return;
      }
      return;
    }
    clearTimeout(pending.timer); this.#pending.delete(input.taskId);
    if (input.ok && pending.task.method === "agent.self_upgrade") {
      this.#restarting.set(input.nodeId, Date.now());
    }
    this.#count(input.ok ? "completed" : "failed", pending.task.method);
    if (!input.ok) this.#count("failed");
    logger.info("收到 Agent 任务结果", { nodeId: input.nodeId, taskId: input.taskId, ok: input.ok, code: input.code === undefined ? null : String(input.code) });
    pending.resolve({ ...input, stdout: String(input.stdout ?? "").slice(0, 8 * 1024 * 1024), stderr: String(input.stderr ?? "").slice(0, 8 * 1024 * 1024) });
    this.#wake(input.nodeId);
  }
}
