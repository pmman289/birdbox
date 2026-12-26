import { randomUUID } from "node:crypto";

import { incompatibleTask, isBackgroundMethod, type AgentTask, type AgentTaskResult } from "./agent-protocol.js";
import { fail } from "./errors.js";
import { logger } from "./logger.js";

export { isBackgroundMethod } from "./agent-protocol.js";

const MAX_TASKS_PER_NODE = 32;
const MAX_BACKGROUND_TASKS_PER_NODE = 8;
const MAX_POLLS_PER_NODE = 2;
const MAX_NODE_BYTES = 64 * 1024 * 1024;
const MAX_QUEUE_BYTES = 256 * 1024 * 1024;
const HISTORY_MS = 10 * 60_000;
const HISTORY_ENTRIES = 512;

interface Delivery {
  owner: string;
  task: AgentTask;
  /** Only a pending handshake can expire and be delivered again. */
  confirmation?: { timer: NodeJS.Timeout; until: number };
}

interface PendingTask {
  task: AgentTask;
  queuedFor?: string;
  bytes: number;
  exclusive: boolean;
  delivery?: Delivery;
  previousRegistration?: boolean;
  deadline: number;
  timer: NodeJS.Timeout;
  resolve(result: AgentTaskResult): void;
}

interface PollWaiter {
  owner: string;
  deliveryAck: boolean;
  finish(task: AgentTask | null): void;
}

type TaskCounts = { dispatched: number; completed: number; failed: number; timeout: number };
type Receipt = { nodeId: string; owner?: string; deliveryId?: string; expiresAt: number };
type Expired = Receipt & { method: string; counted: boolean };

function remember<T extends Receipt>(records: Map<string, T>, id: string, record: T): void {
  // Insertion order is also expiration order. Keep only small identifiers,
  // never a result, configuration or request body.
  const now = Date.now();
  for (const [key, item] of records) {
    if (records.size < HISTORY_ENTRIES && item.expiresAt > now) break;
    records.delete(key);
  }
  records.set(id, record);
}

function failure(nodeId: string, code: string, stderr: string, taskId = ""): AgentTaskResult {
  return { nodeId, taskId, ok: false, stdout: "", stderr, code };
}

/**
 * Each node has a FIFO set of tasks. An attempt is a separate object so a
 * late socket close cannot undo a newer handoff. Legacy clients take work
 * immediately. With delivery_ack the writer slot is reserved until the Agent
 * confirms receipt or its short confirmation window closes.
 */
export class AgentTaskQueue {
  readonly #byNode = new Map<string, Set<PendingTask>>();
  readonly #pending = new Map<string, PendingTask>();
  readonly #waiters = new Map<string, Set<PollWaiter>>();
  readonly #expired = new Map<string, Expired>();
  readonly #completed = new Map<string, Receipt>();
  readonly #counts = new Map<string, TaskCounts>();
  #lateResults = 0;
  #redeliveries = 0;
  #bytes = 0;
  #closed = false;

  close(): void {
    this.#closed = true;
    for (const id of new Set([...this.#waiters.keys(), ...this.#byNode.keys()])) {
      this.disconnect(id, "CONTROLLER_STOPPING", "主控正在关闭");
    }
    this.#expired.clear();
    this.#completed.clear();
  }

  stats() {
    const counts = [...this.#counts.values()];
    return {
      pending: this.#pending.size,
      queued: [...this.#pending.values()].filter(item => !item.delivery).length,
      pendingBytes: this.#bytes,
      waitingPolls: [...this.#waiters.values()].reduce((total, set) => total + set.size, 0),
      awaitingConfirmation: [...this.#pending.values()].filter(item => item.delivery?.confirmation).length,
      redeliveries: this.#redeliveries,
      lateResults: this.#lateResults,
      timeouts: counts.reduce((sum, item) => sum + item.timeout, 0),
      failures: counts.reduce((sum, item) => sum + item.failed, 0),
      byMethod: Object.fromEntries([...this.#counts].map(([method, values]) => [method, { ...values }])),
    };
  }

  pendingTasks(nodeId?: string) {
    return [...this.#pending.values()]
      .filter(({ task }) => !nodeId || task.nodeId === nodeId)
      .map(({ task: { taskId, nodeId, method }, delivery }) => ({ taskId, nodeId, method, delivered: !!delivery }));
  }

  enqueue(task: AgentTask, bytes: number, signal?: AbortSignal, exclusive = false, queuedFor?: string): Promise<AgentTaskResult> {
    const { nodeId, method, taskId } = task;
    if (this.#closed) return Promise.resolve(failure(nodeId, "CONTROLLER_STOPPING", "主控正在关闭"));
    if (signal?.aborted) return Promise.resolve(failure(nodeId, "TASK_CANCELLED", "Agent 任务已取消"));
    this.#expireOverdue(nodeId);
    if (this.#pending.has(taskId) || this.#completed.has(taskId) || this.#expired.has(taskId)) {
      return Promise.resolve(failure(nodeId, "INVALID_TASK", "Agent 任务 ID 重复"));
    }
    const tasks = this.#byNode.get(nodeId) ?? new Set<PendingTask>();
    const background = [...tasks].filter(item => isBackgroundMethod(item.task.method));
    if (isBackgroundMethod(method) && background.length >= MAX_BACKGROUND_TASKS_PER_NODE) {
      return Promise.resolve(failure(nodeId, "TASK_DEDUPED", "后台状态查询已在队列中"));
    }
    const nodeBytes = [...tasks].reduce((total, item) => total + item.bytes, 0);
    if (this.#bytes + bytes > MAX_QUEUE_BYTES || nodeBytes + bytes > MAX_NODE_BYTES) {
      return Promise.resolve(failure(nodeId, "TASK_QUEUE_FULL", "Agent 等待中的任务参数总量已达上限"));
    }
    if (tasks.size >= MAX_TASKS_PER_NODE) {
      const replaceable = background.find(item => !item.delivery);
      if (!replaceable || isBackgroundMethod(method)) {
        return Promise.resolve(failure(nodeId, "TASK_QUEUE_FULL", "Agent 任务队列已满"));
      }
      this.#drop(replaceable, "TASK_PREEMPTED", "后台 Agent 任务已让位给高优先级操作");
    }

    const counts = this.#counts.get(method) ?? { dispatched: 0, completed: 0, failed: 0, timeout: 0 };
    counts.dispatched++;
    this.#counts.set(method, counts);
    return new Promise(resolve => {
      const onAbort = (): void => { this.cancel(taskId); };
      const deadline = Date.parse(task.deadlineAt);
      const timer = setTimeout(() => {
        this.#drop(item, "AGENT_TIMEOUT", "Agent 任务超时");
        this.#wake(nodeId);
      }, Math.max(0, deadline - Date.now()));
      timer.unref();
      const item: PendingTask = {
        task, queuedFor, bytes, timer, deadline, exclusive: exclusive || !isBackgroundMethod(method),
        resolve(result) {
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        },
      };
      tasks.add(item);
      this.#bytes += bytes;
      this.#byNode.set(nodeId, tasks);
      this.#pending.set(taskId, item);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#wake(nodeId);
    });
  }

  poll(nodeId: string, owner: string, waitMs: number, signal?: AbortSignal, deliveryAck = false): Promise<AgentTask | null> {
    if (this.#closed || signal?.aborted) return Promise.resolve(null);
    const waiters = this.#waiters.get(nodeId) ?? new Set<PollWaiter>();
    if (waiters.size >= MAX_POLLS_PER_NODE) fail(429, "该节点已有长轮询等待中", "AGENT_POLL_LIMIT");
    return new Promise(resolve => {
      const waiter: PollWaiter = {
        owner, deliveryAck,
        finish: task => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          waiters.delete(waiter);
          if (!waiters.size) this.#waiters.delete(nodeId);
          resolve(task);
        },
      };
      const onAbort = (): void => waiter.finish(null);
      const timer = setTimeout(onAbort, Math.max(250, Math.min(waitMs, 30_000)));
      waiters.add(waiter);
      this.#waiters.set(nodeId, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#wake(nodeId);
    });
  }

  #wake(nodeId: string): void {
    this.#expireOverdue(nodeId);
    const waiters = this.#waiters.get(nodeId);
    const tasks = this.#byNode.get(nodeId);
    if (!waiters?.size || !tasks?.size) return;
    let busy = [...tasks].some(item => item.exclusive && item.delivery);
    for (const waiter of waiters) {
      const waiting = [...tasks].filter(item => !item.delivery);
      const next = busy ? waiting.find(item => !item.exclusive)
        : waiting.find(item => item.exclusive) ?? waiting[0];
      if (!next) break;
      const task = { ...next.task };
      const attempt: Delivery = { task, owner: waiter.owner };
      if (waiter.deliveryAck) {
        task.deliveryId = randomUUID();
        // Leave time to download large configuration bundles on slow links.
        const windowMs = next.bytes > 1024 * 1024 ? 40_000 : 10_000;
        const timer = setTimeout(() => this.requeue(task), windowMs);
        timer.unref();
        attempt.confirmation = { timer, until: Date.now() + windowMs };
      }
      next.delivery = attempt;
      busy ||= next.exclusive;
      waiter.finish(task);
    }
  }

  /** Retrying a lost confirmation is harmless. A stale attempt never starts. */
  confirm(nodeId: string, owner: string, taskId: string, deliveryId: string): boolean {
    this.#wake(nodeId);
    const delivery = this.#pending.get(taskId)?.delivery;
    if (!delivery || delivery.owner !== owner || delivery.task.nodeId !== nodeId || delivery.task.deliveryId !== deliveryId) return false;
    clearTimeout(delivery.confirmation?.timer);
    delivery.confirmation = undefined;
    return true;
  }

  delivered(nodeId: string, owner: string, taskId: string): boolean {
    const item = this.#pending.get(taskId);
    return item?.delivery?.owner === owner && !item.delivery.confirmation && item.task.nodeId === nodeId && item.deadline > Date.now();
  }

  requeue(task: AgentTask): void {
    const item = this.#pending.get(task.taskId);
    if (!item?.delivery || item.delivery.task !== task) return;
    if (task.deliveryId && !item.delivery.confirmation) return;
    if (item.previousRegistration) {
      this.cancel(task.taskId, "AGENT_REGISTRATION_CHANGED", "Agent 已重新注册，请核对目标节点后重试");
      return;
    }
    this.#release(item);
    this.#wake(task.nodeId);
  }

  #release(item: PendingTask): void {
    clearTimeout(item.delivery?.confirmation?.timer);
    item.delivery = undefined;
    this.#redeliveries++;
    const { nodeId, taskId, method } = item.task;
    logger.warn("Agent 任务投递未完成，已重新入队", { nodeId, taskId, method });
  }

  cancel(taskId: string, code = "TASK_CANCELLED", message = "Agent 任务已取消"): boolean {
    const item = this.#pending.get(taskId);
    if (!item) return false;
    this.#drop(item, code, message);
    this.#wake(item.task.nodeId);
    return true;
  }

  disconnect(nodeId: string, code: string, message: string): void {
    for (const waiter of this.#waiters.get(nodeId) ?? []) waiter.finish(null);
    for (const item of this.#byNode.get(nodeId) ?? []) this.#drop(item, code, message);
  }

  registrationChanged(nodeId: string, agent: { capabilities: string[]; agentVersion: string }, handover: boolean): void {
    for (const waiter of this.#waiters.get(nodeId) ?? []) waiter.finish(null);
    for (const item of this.#byNode.get(nodeId) ?? []) {
      if (handover) {
        // Never move a queued or unconfirmed mutation to a different machine.
        // The previous installation may still finish an accepted task.
        if (item.delivery && !item.delivery.confirmation) item.previousRegistration = true;
        else this.#drop(item, "AGENT_REGISTRATION_CHANGED", "Agent 安装实例已更换，请核对目标节点后重试");
        continue;
      }
      if (item.delivery?.confirmation) this.#release(item);
      // A download already in progress still owns the upgrade slot. Let it
      // report its outcome, but never deliver its binary to the replacement.
      if (item.task.method === "agent.self_upgrade") {
        if (item.delivery) item.previousRegistration = true;
        else this.#drop(item, "AGENT_REGISTRATION_CHANGED", "Agent 已重新注册，请核对目标节点后重试");
      } else if (!item.delivery) {
        const reason = incompatibleTask(agent, item.task.method, item.bytes);
        if (reason) this.#drop(item, "AGENT_UPGRADE_REQUIRED", reason);
      }
    }
  }

  complete(input: AgentTaskResult, owner: string, deliveryId?: string): { accepted: boolean; task?: AgentTask } {
    const { taskId, nodeId } = input;
    this.#expireOverdue(nodeId);
    const item = this.#pending.get(taskId);
    if (!item?.delivery || item.delivery.owner !== owner || item.task.nodeId !== nodeId || item.delivery.confirmation || item.delivery.task.deliveryId !== deliveryId) {
      this.#wake(nodeId);
      const expired = this.#expired.get(taskId);
      if (expired?.nodeId === nodeId && expired.owner === owner && expired.deliveryId === deliveryId && expired.expiresAt > Date.now() && !expired.counted) {
        expired.counted = true;
        this.#lateResults++;
        logger.info("收到超时任务的迟到结果", { nodeId, taskId, method: expired.method, ok: input.ok });
      }
      const prior = this.#completed.get(taskId);
      return { accepted: prior?.nodeId === nodeId && prior.owner === owner && prior.deliveryId === deliveryId && prior.expiresAt > Date.now() };
    }
    const result = {
      ...input,
      stdout: String(input.stdout ?? "").slice(0, 8 * 1024 * 1024),
      stderr: String(input.stderr ?? "").slice(0, 8 * 1024 * 1024),
    };
    remember(this.#completed, taskId, { nodeId, owner, deliveryId, expiresAt: Date.now() + HISTORY_MS });
    this.#finish(item, result, input.ok ? "completed" : "failed");
    if (item.previousRegistration) {
      this.#wake(nodeId);
      return { accepted: true };
    }
    if (input.ok && item.task.method === "agent.self_upgrade") {
      this.disconnect(nodeId, "AGENT_RESTARTING", "Agent 升级后正在重启，等待重新注册");
    } else {
      this.#wake(nodeId);
    }
    return { accepted: true, task: item.task };
  }

  #expireOverdue(nodeId: string): void {
    const now = Date.now();
    for (const item of this.#byNode.get(nodeId) ?? []) {
      if (item.deadline <= now) this.#drop(item, "AGENT_TIMEOUT", "Agent 任务超时");
      else if (item.delivery?.confirmation && item.delivery.confirmation.until <= now) this.#release(item);
    }
  }

  #drop(item: PendingTask, code: string, message: string): void {
    const { taskId, nodeId, method } = item.task;
    const timeout = code === "AGENT_TIMEOUT";
    if (timeout || code === "TASK_CANCELLED") {
      remember(this.#expired, taskId, {
        nodeId, method, counted: false, owner: item.delivery?.owner ?? item.queuedFor,
        deliveryId: item.delivery?.task.deliveryId, expiresAt: Date.now() + HISTORY_MS,
      });
    }
    if (timeout) logger.warn(message, { nodeId, method, taskId, timeoutMs: item.deadline - Date.parse(item.task.createdAt) });
    this.#finish(item, failure(nodeId, code, message, taskId), timeout ? "timeout" : "failed");
  }

  #finish(item: PendingTask, result: AgentTaskResult, outcome: "completed" | "failed" | "timeout"): void {
    const { taskId, nodeId, method } = item.task;
    clearTimeout(item.timer);
    clearTimeout(item.delivery?.confirmation?.timer);
    this.#bytes -= item.bytes;
    this.#pending.delete(taskId);
    const tasks = this.#byNode.get(nodeId);
    tasks?.delete(item);
    if (!tasks?.size) this.#byNode.delete(nodeId);
    this.#counts.get(method)![outcome]++;
    item.resolve(result);
  }
}
