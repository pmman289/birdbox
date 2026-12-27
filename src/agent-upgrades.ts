import type { AgentBatchUpgradeItem as Item, AgentBatchUpgradeJob as Job, AgentUpgradeResponse } from "../packages/contracts/src/api.js";
import { MAX_BATCH_AGENTS, MAX_PREVIOUS_BATCHES, REGISTRATION_WAIT_MS, knownAgentVersion } from "../packages/contracts/src/agent-upgrades.js";
import { AGENT_ID, type AgentTaskResult } from "./agent-protocol.js";
import { UpgradeHistoryStore, activeUpgrade, batchSummary } from "./agent-upgrade-history.js";
import type { StateDatabase } from "./database.js";
import { fail } from "./errors.js";

export interface AgentBatchUpgradeInput {
  nodeId: string;
  params: Record<string, unknown>;
  skipReason?: string;
  skipKind?: Item["skipKind"];
  isCurrent?: () => boolean;
}

interface Options {
  database: StateDatabase;
  makeId: (prefix: string) => string;
  onEvent: (level: string, message: string, nodeId?: string) => void;
  connected: (nodeId: string) => boolean;
  dispatch: (input: AgentBatchUpgradeInput, queued: (taskId: string) => void) => Promise<AgentTaskResult>;
}

const now = () => new Date().toISOString();
const interrupted = "控制器重启时升级尚未确认，未重发下载。请核对节点服务和运行版本。";
const notStarted = "前一节点升级结果待核对，后续节点未启动";

function candidate(nodeId: string, targetVersion: string): Item {
  return {
    nodeId, targetVersion, status: "pending", startedAt: null, finishedAt: null, verifyUntil: null,
    runningVersion: null, error: null,
  };
}

function finish(item: Item, status: "success" | "failed" | "skipped" | "unconfirmed", error: string | null) {
  item.status = status;
  item.error = error;
  item.verifyUntil = null;
  item.finishedAt = now();
}

function finishJob(job: Job) {
  job.status = "completed";
  job.finishedAt = now();
  job.currentNodeId = null;
}

function receipt(input: AgentTaskResult, targetVersion: string): AgentUpgradeResponse {
  return {
    taskId: input.taskId, nodeId: input.nodeId, targetVersion, ok: input.ok,
    stage: input.ok ? "replaced" : "failed",
    stdout: input.stdout.slice(0, 4096), stderr: input.stderr.slice(0, 4096),
    code: typeof input.code === "string" ? input.code.slice(0, 128) : input.code,
    ...(input.ok ? { result: { version: targetVersion } } : {}),
  };
}

/** A heartbeat is not registration. Arm this latch synchronously when the
 * queue accepts a matching result, before another request can register. */
function registrationWait(nodeId: string, until = Date.now() + REGISTRATION_WAIT_MS) {
  let settle!: (version: string | null) => void;
  const outcome = new Promise<string | null>(resolve => { settle = resolve; });
  const remaining = Math.min(REGISTRATION_WAIT_MS, until - Date.now());
  const timer = setTimeout(() => settle(null), Math.max(0, remaining));
  timer.unref();
  return {
    nodeId, outcome, until: new Date(until).toISOString(),
    settle(version: string | null) {
      clearTimeout(timer);
      settle(Date.now() < until ? version : null);
    },
  };
}

type RegistrationWait = ReturnType<typeof registrationWait>;

export class AgentUpgrades {
  readonly history: UpgradeHistoryStore;
  #single: Item | null = null;
  #batch: Job | null = null;
  #previous: Job[] = [];
  #reserved = false;
  #closed = false;
  #queued?: string;
  #waiting?: RegistrationWait;

  constructor(private readonly options: Options) {
    this.history = new UpgradeHistoryStore(options.database);
  }

  async initialize() {
    const { single, batch, previous } = await this.history.load();
    this.#previous = previous ?? [];
    this.#single = single;
    this.#batch = batch;
    const running = batch?.status === "running" ? batch : null;
    const item = running ? running.items.find(activeUpgrade) : activeUpgrade(single) ? single : null;
    if (!item) return;
    for (const other of running?.items ?? []) {
      if (other.status === "pending") {
        other.skipKind = "not_started";
        finish(other, "skipped", "控制器已重启，未自动重发升级任务");
      }
    }
    // Credentials and download requests are never stored. Only the bounded
    // observation of an acknowledged replacement can continue after restart.
    if (item.status === "verifying" && item.verifyUntil && Date.parse(item.verifyUntil) > Date.now()) {
      this.#waiting = registrationWait(item.nodeId, Date.parse(item.verifyUntil));
      void this.#resume(item, this.#waiting, running);
    } else {
      finish(item, "unconfirmed", interrupted);
      if (running) finishJob(running);
      await this.#save();
    }
  }

  async #resume(item: Item, wait: RegistrationWait, job: Job | null) {
    await this.#verify(item, wait);
    if (this.#closed) return;
    if (job) finishJob(job);
    await this.#save();
  }

  #save() { return this.history.save(this.#single, this.#batch, this.#previous); }
  get previous() { return structuredClone(this.#previous); }
  get single() { return structuredClone(this.#single); }
  get batch() { return structuredClone(this.#batch); }
  get busy() { return this.#reserved || activeUpgrade(this.#single) || this.#batch?.status === "running"; }

  beginSingle() {
    this.history.assertAvailable();
    if (this.#closed || this.busy) return false;
    this.#reserved = true;
    return true;
  }
  endSingle() { this.#reserved = false; }

  close() {
    this.#closed = true;
    this.#waiting?.settle(null);
  }

  replaced(nodeId: string, taskId: string) {
    if (!this.#closed && this.#queued === taskId && !this.#waiting) this.#waiting = registrationWait(nodeId);
  }

  registered(nodeId: string, version: string | null) {
    if (this.#waiting?.nodeId === nodeId) this.#waiting.settle(version);
  }

  async singleUpgrade(input: AgentBatchUpgradeInput): Promise<AgentUpgradeResponse> {
    const version = target(input.params.version);
    if (!this.#reserved || this.#closed || activeUpgrade(this.#single)) fail(409, "已有升级任务正在执行", "AGENT_UPGRADE_RUNNING");
    const item = this.#single = candidate(input.nodeId, version);
    const wait = await this.#install(item, input);
    if (wait) void this.#resume(item, wait, null);
    else if (!this.#closed) await this.#save();
    this.history.assertAvailable();
    if (!item.result) fail(503, item.error ?? "升级结果待核实", "AGENT_UPGRADE_UNCONFIRMED");
    return item.result;
  }

  startBatch(inputs: AgentBatchUpgradeInput[], version?: string): Job {
    this.history.assertAvailable();
    if (this.#closed) fail(503, "主控正在关闭", "CONTROLLER_STOPPING");
    if (this.busy) fail(409, "已有 Agent 批量升级任务正在执行，请等待完成", "BATCH_UPGRADE_RUNNING");
    if (!inputs.length || inputs.length > MAX_BATCH_AGENTS || inputs.some(item => !AGENT_ID.test(item.nodeId))
      || new Set(inputs.map(item => item.nodeId)).size !== inputs.length) {
      fail(400, "请选择 1 至 100 个不同的 Agent 节点", "INVALID_BATCH_UPGRADE_NODES");
    }
    const targetVersion = target(version ?? inputs.find(input => input.params.version)?.params.version ?? "unknown");
    const createdAt = now();
    if (this.#batch) this.#previous = [batchSummary(this.#batch), ...this.#previous].slice(0, MAX_PREVIOUS_BATCHES);
    this.#batch = {
      id: this.options.makeId("agent_batch_upgrade"), status: "running", targetVersion,
      createdAt, startedAt: createdAt, finishedAt: null, currentNodeId: null,
      items: inputs.map(input => candidate(input.nodeId, targetVersion)),
    };
    void this.#runBatch(inputs, this.#batch);
    return this.batch!;
  }

  async #runBatch(inputs: AgentBatchUpgradeInput[], job: Job) {
    let stop = false;
    for (const [index, input] of inputs.entries()) {
      if (this.#closed) return;
      const item = job.items[index]!;
      const reason = stop ? notStarted : input.skipReason
        ?? (!this.options.connected(item.nodeId) ? "Agent 当前未连接" : undefined)
        ?? (input.isCurrent && !input.isCurrent() ? "排队期间 Agent 已重新注册，请核对版本和架构后重新升级" : undefined);
      if (reason) {
        item.skipKind = stop ? "not_started" : input.skipReason ? input.skipKind
          : reason === "Agent 当前未连接" ? "offline" : "registration_changed";
        finish(item, "skipped", reason);
        continue;
      }
      job.currentNodeId = input.nodeId;
      const wait = await this.#install(item, input);
      if (wait) await this.#verify(item, wait);
      // A replaced binary reporting the wrong version can affect the
      // entire release. Do not propagate it to the rest of this batch.
      stop = item.status === "unconfirmed" || (item.status === "failed" && !!wait) || !!this.history.warning;
    }
    if (this.#closed) return;
    finishJob(job);
    if (!await this.#save()) return;
    const count = (status: Item["status"]) => job.items.filter(item => item.status === status).length;
    const level = count("failed") || count("unconfirmed") ? "error" : count("skipped") ? "warning" : "success";
    this.options.onEvent(level, `Agent 批量升级 ${job.id} 已结束，已上线 ${count("success")}，失败 ${count("failed")}，待核实 ${count("unconfirmed")}，跳过 ${count("skipped")}`);
  }

  async #install(item: Item, input: AgentBatchUpgradeInput): Promise<RegistrationWait | undefined> {
    item.status = "running";
    item.startedAt = now();
    if (!await this.#save() || this.#closed) {
      finish(item, "unconfirmed", "无法核实升级记录，已暂停下发");
      return;
    }
    if (input.isCurrent && !input.isCurrent()) {
      finish(item, "failed", "Agent 注册已变化，未下发升级");
      return;
    }
    if (item.targetVersion === "unknown" || item.targetVersion !== input.params.version) {
      finish(item, "failed", "未能核实目标版本，未下发升级");
      return;
    }
    let result: AgentTaskResult;
    try {
      result = await this.options.dispatch(input, id => { this.#queued = id; });
    } catch {
      finish(item, "unconfirmed", "升级下发中断，请核对节点运行版本");
      return;
    } finally {
      this.#queued = undefined;
    }
    item.result = receipt(result, item.targetVersion);
    if (!result.ok) {
      const unknown = ["AGENT_TIMEOUT", "AGENT_CREDENTIAL_CHANGED", "CONTROLLER_STOPPING"].includes(String(result.code));
      finish(item, unknown ? "unconfirmed" : "failed", unknown ? "升级回执超时或中断，请核对运行版本" : "升级失败，请核对节点日志");
      return;
    }
    const wait = this.#waiting;
    if (!wait || wait.nodeId !== item.nodeId) {
      finish(item, "unconfirmed", "回执来自已被替换的注册实例，请核对原节点和当前运行版本");
      return;
    }
    item.status = "verifying";
    item.verifyUntil = wait.until;
    await this.#save();
    return wait;
  }

  async #verify(item: Item, wait: RegistrationWait) {
    const version = await wait.outcome;
    this.#waiting = undefined;
    if (this.#closed) return;
    item.runningVersion = knownAgentVersion(version) ? version : null;
    if (version !== null && !item.runningVersion) finish(item, "unconfirmed", "文件已替换，重新注册时运行版本未知，请核对 Agent 注册信息");
    else if (version === item.targetVersion) finish(item, "success", null);
    else if (version) finish(item, "failed", `文件已替换，重新注册的版本为 ${version}，目标版本为 ${item.targetVersion}`);
    else finish(item, "unconfirmed", "文件已替换，未在期限内核实原实例的新注册，请检查运行版本和服务日志");
  }
}

function target(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 80) fail(503, "Agent 目标版本不合法", "AGENT_RELEASE_INVALID");
  return value;
}
