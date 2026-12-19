import type { AgentTask, AgentTaskResult } from "./agent-protocol.js";
import { logger } from "./logger.js";

const MAX_TASKS_PER_NODE = 32;
const MAX_BACKGROUND_TASKS_PER_NODE = 8;
const BACKGROUND_METHODS = new Set([
  "system.info", "system.interfaces", "network.ip_rules.inspect",
  "bird.inspect", "bird.protocol", "bird.routes", "bird.ospf", "bird.access",
]);

export function isBackgroundMethod(method: string): boolean {
  return BACKGROUND_METHODS.has(method);
}

interface PendingTask {
  task: AgentTask;
  exclusive: boolean;
  delivered: boolean;
  previousRegistration?: boolean;
  deadline: number;
  timer: NodeJS.Timeout;
  resolve(result: AgentTaskResult): void;
}

type PollWaiter = (task: AgentTask | null) => void;
type TaskCounts = { dispatched: number; completed: number; failed: number; timeout: number };

function failure(nodeId: string, code: string, stderr: string, taskId = ""): AgentTaskResult {
  return { nodeId, taskId, ok: false, stdout: "", stderr, code };
}

/**
 * Each node has one insertion-ordered set of live tasks. Delivery only flips a
 * flag, so retries preserve order and timeouts cannot leave orphaned payloads.
 * Only the id index and bounded late-result metadata are shared across nodes.
 */
export class AgentTaskQueue {
  readonly #byNode = new Map<string, Set<PendingTask>>();
  readonly #pending = new Map<string, PendingTask>();
  readonly #waiters = new Map<string, Set<PollWaiter>>();
  readonly #expired = new Map<string, { nodeId: string; method: string; expiresAt: number }>();
  readonly #counts = new Map<string, TaskCounts>();
  #lateResults = 0;
  #closed = false;

  /** Active deployments have drained. Release idle polls and outstanding reads. */
  close(): void {
    this.#closed = true;
    for (const id of new Set([...this.#waiters.keys(), ...this.#byNode.keys()])) {
      this.disconnect(id, "CONTROLLER_STOPPING", "主控正在关闭");
    }
    this.#expired.clear();
  }

  stats() {
    const counts = [...this.#counts.values()];
    return {
      pending: this.#pending.size,
      queued: [...this.#pending.values()].filter(item => !item.delivered).length,
      lateResults: this.#lateResults,
      timeouts: counts.reduce((sum, item) => sum + item.timeout, 0),
      failures: counts.reduce((sum, item) => sum + item.failed, 0),
      byMethod: Object.fromEntries([...this.#counts].map(([method, values]) => [method, { ...values }])),
    };
  }

  pendingTasks(nodeId?: string) {
    return [...this.#pending.values()]
      .filter(({ task }) => !nodeId || task.nodeId === nodeId)
      .map(({ task: { taskId, nodeId, method }, delivered }) => ({ taskId, nodeId, method, delivered }));
  }

  enqueue(task: AgentTask, timeoutMs: number, signal?: AbortSignal, exclusive = false): Promise<AgentTaskResult> {
    const { nodeId, method, taskId } = task;
    if (this.#closed) return Promise.resolve(failure(nodeId, "CONTROLLER_STOPPING", "主控正在关闭"));
    if (signal?.aborted) return Promise.resolve(failure(nodeId, "TASK_CANCELLED", "Agent 任务已取消"));
    this.#expireOverdue(nodeId);
    const tasks = this.#byNode.get(nodeId) ?? new Set<PendingTask>();
    const background = [...tasks].filter(item => isBackgroundMethod(item.task.method));
    if (isBackgroundMethod(method) && background.length >= MAX_BACKGROUND_TASKS_PER_NODE) {
      return Promise.resolve(failure(nodeId, "TASK_DEDUPED", "后台状态查询已在队列中"));
    }
    if (tasks.size >= MAX_TASKS_PER_NODE) {
      const replaceable = background.find(item => !item.delivered);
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
      const timer = setTimeout(() => {
        this.#drop(item, "AGENT_TIMEOUT", "Agent 任务超时");
        this.#wake(nodeId);
      }, timeoutMs);
      timer.unref();
      const item: PendingTask = {
        task, timer, delivered: false, exclusive: exclusive || !isBackgroundMethod(method),
        deadline: Date.parse(task.deadlineAt),
        resolve(result) {
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        },
      };
      tasks.add(item);
      this.#byNode.set(nodeId, tasks);
      this.#pending.set(taskId, item);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#wake(nodeId);
    });
  }

  poll(nodeId: string, waitMs: number, signal?: AbortSignal): Promise<AgentTask | null> {
    if (this.#closed || signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const waiters = this.#waiters.get(nodeId) ?? new Set<PollWaiter>();
      const finish: PollWaiter = task => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(finish);
        if (!waiters.size) this.#waiters.delete(nodeId);
        resolve(task);
      };
      const onAbort = (): void => finish(null);
      const timer = setTimeout(onAbort, Math.max(250, Math.min(waitMs, 30_000)));
      waiters.add(finish);
      this.#waiters.set(nodeId, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#wake(nodeId);
    });
  }

  #wake(nodeId: string): void {
    const waiters = this.#waiters.get(nodeId);
    if (!waiters?.size) return;
    this.#expireOverdue(nodeId);
    const tasks = this.#byNode.get(nodeId);
    if (!tasks?.size) return;
    let busy = [...tasks].some(item => item.exclusive && item.delivered);
    for (const waiter of waiters) {
      // A writer has priority, but only a read may pass a running writer.
      const waiting = [...tasks].filter(item => !item.delivered);
      const next = busy ? waiting.find(item => !item.exclusive)
        : waiting.find(item => item.exclusive) ?? waiting[0];
      if (!next) break;
      next.delivered = true;
      busy ||= next.exclusive;
      waiter(next.task);
    }
  }

  delivered(nodeId: string, taskId: string): boolean {
    const item = this.#pending.get(taskId);
    return !!item?.delivered && item.task.nodeId === nodeId && item.deadline > Date.now();
  }

  requeue(task: AgentTask): void {
    const item = this.#pending.get(task.taskId);
    if (!item?.delivered || item.task !== task) return;
    if (item.previousRegistration) {
      this.cancel(task.taskId, "AGENT_REGISTRATION_CHANGED", "Agent 已重新注册，请核对版本和架构后重新升级");
      return;
    }
    item.delivered = false;
    logger.warn("Agent 任务投递失败，已重新入队", { nodeId: task.nodeId, taskId: task.taskId, method: task.method });
    this.#wake(task.nodeId);
  }

  cancel(taskId: string, code = "TASK_CANCELLED", message = "Agent 任务已取消"): boolean {
    const item = this.#pending.get(taskId);
    if (!item) return false;
    this.#drop(item, code, message);
    this.#wake(item.task.nodeId);
    return true;
  }

  disconnect(nodeId: string, code: string, message: string): void {
    for (const waiter of this.#waiters.get(nodeId) ?? []) waiter(null);
    for (const item of this.#byNode.get(nodeId) ?? []) this.#drop(item, code, message);
  }

  registrationChanged(nodeId: string): void {
    for (const item of this.#byNode.get(nodeId) ?? []) {
      if (item.task.method !== "agent.self_upgrade") continue;
      // A download already in progress still owns the upgrade slot. Let it
      // report its outcome, but never deliver its binary to the replacement.
      if (item.delivered) item.previousRegistration = true;
      else this.#drop(item, "AGENT_REGISTRATION_CHANGED", "Agent 已重新注册，请核对版本和架构后重新升级");
    }
    this.#wake(nodeId);
  }

  complete(input: AgentTaskResult): AgentTask | null {
    const { taskId, nodeId } = input;
    this.#expireOverdue(nodeId);
    const item = this.#pending.get(taskId);
    if (!item?.delivered || item.task.nodeId !== nodeId) {
      this.#wake(nodeId);
      const expired = this.#expired.get(taskId);
      if (expired?.nodeId === nodeId && expired.expiresAt > Date.now()) {
        this.#lateResults++;
        logger.info("收到超时任务的迟到结果", { nodeId, taskId, method: expired.method, ok: input.ok });
      }
      return null;
    }
    const result = {
      ...input,
      stdout: String(input.stdout ?? "").slice(0, 8 * 1024 * 1024),
      stderr: String(input.stderr ?? "").slice(0, 8 * 1024 * 1024),
    };
    this.#finish(item, result, input.ok ? "completed" : "failed");
    if (item.previousRegistration) {
      this.#wake(nodeId);
      return null;
    }
    if (input.ok && item.task.method === "agent.self_upgrade") {
      this.disconnect(nodeId, "AGENT_RESTARTING", "Agent 升级后正在重启，等待重新注册");
    } else {
      this.#wake(nodeId);
    }
    return item.task;
  }

  #expireOverdue(nodeId: string): void {
    const now = Date.now();
    for (const item of this.#byNode.get(nodeId) ?? []) {
      if (item.deadline <= now) this.#drop(item, "AGENT_TIMEOUT", "Agent 任务超时");
    }
  }

  #drop(item: PendingTask, code: string, message: string): void {
    const { taskId, nodeId, method } = item.task;
    const timeout = code === "AGENT_TIMEOUT";
    if (timeout || code === "TASK_CANCELLED") {
      const now = Date.now();
      for (const [id, entry] of this.#expired) if (entry.expiresAt <= now) this.#expired.delete(id);
      if (this.#expired.size >= 512) this.#expired.delete(this.#expired.keys().next().value!);
      this.#expired.set(taskId, { nodeId, method, expiresAt: now + 10 * 60_000 });
    }
    if (timeout) logger.warn(message, { nodeId, method, taskId, timeoutMs: item.deadline - Date.parse(item.task.createdAt) });
    this.#finish(item, failure(nodeId, code, message, taskId), timeout ? "timeout" : "failed");
  }

  #finish(item: PendingTask, result: AgentTaskResult, outcome: "completed" | "failed" | "timeout"): void {
    const { taskId, nodeId, method } = item.task;
    clearTimeout(item.timer);
    this.#pending.delete(taskId);
    const tasks = this.#byNode.get(nodeId);
    tasks?.delete(item);
    if (!tasks?.size) this.#byNode.delete(nodeId);
    this.#counts.get(method)![outcome]++;
    item.resolve(result);
  }
}
