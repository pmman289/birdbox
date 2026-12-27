import { randomUUID } from "node:crypto";

import {
  birdControls, isBirdControl, isBirdQuery, isProtocolControl, isServiceOperation,
  type BirdControl, type BirdControlPreview, type BirdControlReceipt, type BirdOptions, type BirdQuery, type BirdQueryResult,
} from "../packages/contracts/src/bird-operations.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { BIRD_CONTROL_TTL_MS } from "../packages/contracts/src/review-request.js";
import { compareManagedFiles, inspectDisk } from "./bird-file-report.js";
import { birdCommand, type BirdCommand } from "./bird-operation-command.js";
import { readBirdAck, readBirdResult, serviceState } from "./bird-operation-output.js";
import { serviceBinding } from "./bird-service-command.js";
import { runBirdOperation, type BirdControlChecks } from "./bird-operation-transport.js";
import type { WithNodeLock } from "./deployment-coordinator.js";
import { fail, safeErrorMessage, type UnknownRecord } from "./errors.js";
import { ExpiringCache } from "./expiring-cache.js";
import { configBundleForNode, findNode } from "./inventory-domain.js";
import { previewHash } from "./preview-cache.js";
import type { InventoryStore } from "./store.js";

type Read = (op: BirdQuery, args?: BirdOptions) => Promise<BirdQueryResult>;

function control(body: UnknownRecord, submitting: boolean) {
  const fields = ["op", "args", "inventoryRevision", ...(submitting ? ["previewId", "candidateHash"] : [])];
  if (Object.keys(body).some(key => !fields.includes(key)) || !isBirdControl(body.op)) fail(400, "请选择有效的 BIRD 变更");
  return birdCommand(body.op, body.args);
}

function stableConfig(output: string) {
  if (/Configuration unconfirmed/i.test(output) || !/Daemon is up and running/i.test(output)) {
    fail(409, "请先处理待确认配置，或等待当前重载结束", "BIRD_CONFIG_BUSY");
  }
}

async function inspectControl(command: BirdCommand<BirdControl>, read: Read) {
  const { op, args } = command;
  if (isServiceOperation(op)) {
    const status = await read("service-status");
    const { Manager, Unit, ActiveState, MainPID, ActiveEnterTimestamp, UnitFileState } = serviceState(status.output);
    const start = op === "service-start" || op === "service-restart";
    const disruptive = op === "service-restart" || op === "service-stop";
    // A stopped or wedged daemon must be recoverable without a working
    // control socket. Show this exception clearly in the confirmation.
    const check = disruptive && ActiveState !== "inactive" && ActiveState !== "failed";
    const config = check ? await read("config-status").catch(() => null) : undefined;
    if (config) stableConfig(config.output);
    const condition = config === null ? "未取得运行配置状态，停止或重启将放弃尚未确认的重载。" : config?.output;
    const disk = start ? await read("disk-check") : null;
    return {
      binding: serviceBinding(Manager, Unit),
      before: [status.output, condition, disk?.output].filter(Boolean).join("\n"),
      identity: [Manager, Unit, ActiveState, MainPID, ActiveEnterTimestamp, UnitFileState, condition],
    };
  }

  const status = await read("status");
  const identity = status.output.split("\n").filter(line => /^(?:Router ID|Hostname|Last reboot|Last reconfiguration)/.test(line));
  if (isProtocolControl(op)) {
    const protocol = args.protocol!;
    const current = await read("details", { protocol });
    const entry = current.protocols![0]!;
    if (op === "restart" && entry.disabled) {
      fail(409, "目标协议已停用，请先启用协议", "BIRD_NOT_APPLIED");
    }
    if (op.startsWith("reload") && entry.state !== "up") {
      fail(409, "协议当前未处于 up 状态，BIRD 不会执行路由刷新", "BIRD_PROTOCOL_DOWN");
    }
    if (args.channel && !entry.channels.some(c => c.name === args.channel)) {
      fail(409, "目标协议没有该通道，请刷新协议详情", "BIRD_CHANNEL_MISSING");
    }
    return {
      before: current.output,
      identity: [identity, entry.name, entry.type, entry.table, entry.state, entry.since, entry.disabled, entry.info,
        entry.channels.map(c => [c.name, c.table, c.state])],
    };
  }
  const config = await read("config-status");
  const unconfirmed = /Configuration unconfirmed/i.test(config.output);
  if (op === "configure-confirm" && !unconfirmed) fail(409, "当前没有等待确认的配置", "BIRD_NOT_APPLIED");
  const reload = op === "configure" || op === "configure-soft";
  if (reload || op === "down" || op === "graceful-restart") stableConfig(config.output);
  const check = reload ? await read("config-check") : undefined;
  return {
    before: [status.output, config.output, check?.output].filter(Boolean).join("\n"),
    identity: [identity, config.output.replace(/undo in [\d.]+ s/gi, "undo pending")],
  };
}

type Verification = Pick<BirdControlReceipt, "outcome" | "message" | "readback">;

async function verifyControl(command: BirdCommand<BirdControl>, read: Read, before: string): Promise<Verification> {
  const { op, args } = command;
  let readback = "";
  const verified = (message: string): Verification => ({ outcome: "verified", message, readback });
  const accepted = (message: string): Verification => ({ outcome: "accepted", message, readback });
  const uncertain = (message: string): Verification => ({ outcome: "unverified", message, readback });
  try {
    if (isProtocolControl(op)) {
      const after = await read("details", { protocol: args.protocol! });
      readback = after.output;
      const entry = after.protocols![0]!;
      if (op === "disable" && entry.state === "down") return verified("协议已停止");
      if (op === "enable" && entry.state === "up") return verified("协议已运行，请继续核对邻居和路由");
      if (op === "debug" || op === "mrtdump") return accepted("BIRD 已受理，请检查日志或设备上预设的 MRT 目标");
      return accepted("BIRD 已受理，协议当前为 " + entry.state + "。请核对邻居及路由收敛情况");
    }
    if (isServiceOperation(op)) {
      readback = (await read("service-status")).output;
      const prior = serviceState(before);
      const { Manager, Unit, ActiveState, UnitFileState, MainPID, ActiveEnterTimestamp } = serviceState(readback);
      if (prior.Manager !== Manager || prior.Unit !== Unit) return uncertain("回读的服务目标已变化，请核对节点绑定");
      if (op === "service-enable" && UnitFileState === "enabled") return verified("已启用开机启动");
      if (op === "service-disable" && UnitFileState === "disabled") return verified("已关闭开机启动");
      if (op === "service-stop" && ActiveState === "inactive") return verified("服务已停止");
      if (op === "service-start" || op === "service-restart") {
        if (ActiveState === "active") {
          readback += "\n" + (await read("status")).output;
          if (op === "service-restart" && prior.ActiveState === "active") {
            const newProcess = MainPID && MainPID !== "0" && prior.MainPID && MainPID !== prior.MainPID;
            const reentered = ActiveEnterTimestamp && prior.ActiveEnterTimestamp && prior.ActiveEnterTimestamp !== ActiveEnterTimestamp;
            if (!newProcess && !reentered) return accepted("服务正在运行，控制通道可用。未取得新进程或启动时间，请核对重启日志");
          }
          return verified("服务已启动，BIRD 控制通道可用。请核对协议收敛情况");
        }
        if (ActiveState === "activating") return accepted("服务正在启动，请稍后刷新");
      }
      return uncertain("服务管理器已受理，回读状态尚未达到预期，请核对服务与日志");
    }
    if (op === "down") return accepted("BIRD 已接受关闭请求。请检查进程是否退出及系统服务是否自动拉起");
    if (op === "graceful-restart") return accepted("BIRD 已接受优雅关闭请求，请确认守护进程重新启动");
    readback = (await read("config-status")).output;
    if (/Configuration unconfirmed/i.test(readback)) {
      return args.timeout ? accepted("已开启定时撤销。请在倒计时结束前核验并确认配置") : uncertain("配置仍在等待确认，请立即核对");
    }
    if (args.timeout) return uncertain("未发现预期的自动撤销计时，请立即核对配置");
    if (/Daemon is up and running/i.test(readback)) {
      return verified(op === "configure-undo" ? "已撤销运行配置，请核对磁盘和库存" : "重载流程已完成，请继续核对路由");
    }
    return accepted("BIRD 正在处理，请稍后核对配置状态");
  } catch (error) {
    return uncertain("命令已受理，状态回读失败。" + safeErrorMessage(error).slice(0, 350));
  }
}

interface RuntimeDependencies {
  store: InventoryStore;
  withNodeOperationLock: WithNodeLock;
  addEvent(level: string, message: string, nodeId: string): unknown;
  run?: typeof runBirdOperation;
}

export class BirdOperationService {
  readonly #tickets = new ExpiringCache<string>(300, BIRD_CONTROL_TTL_MS);
  readonly #run: typeof runBirdOperation;

  constructor(private readonly options: RuntimeDependencies) {
    this.#run = options.run ?? runBirdOperation;
  }

  async #context(nodeId: string, revision?: unknown, signal?: AbortSignal) {
    const inventory = await this.options.store.read();
    const node = findNode(inventory, nodeId);
    const version = this.options.store.revisionOf(inventory);
    if (!version || (revision !== undefined && revision !== version)) {
      fail(409, "库存版本已变化，请刷新节点后重试", "STATE_CONFLICT");
    }
    const read: Read = async (op, args = {}) => {
      const command = birdCommand(op, args);
      const result = await this.#run(node, op, command.args, signal);
      signal?.throwIfAborted();
      return readBirdResult(node.id, version, command, result);
    };
    return { node, read, version, inventory };
  }

  async files(nodeId: string, signal?: AbortSignal) {
    return this.options.withNodeOperationLock(nodeId, async () => {
      const state = await this.options.store.read();
      const node = findNode(state, nodeId);
      const revision = this.options.store.revisionOf(state);
      if (!revision) fail(409, "无法确认库存版本", "STATE_CONFLICT");
      return compareManagedFiles(node, configBundleForNode(state, node), revision, signal);
    });
  }

  async query(nodeId: string, input: UnknownRecord, signal?: AbortSignal) {
    const { op, ...args } = input;
    if (!isBirdQuery(op)) fail(400, "请选择有效的 BIRD 查询");
    const { read } = await this.#context(nodeId, undefined, signal);
    return read(op, birdCommand(op, args).args);
  }

  async #review(nodeId: string, body: UnknownRecord, command: BirdCommand<BirdControl>, signal?: AbortSignal) {
    if (!Number.isSafeInteger(body.inventoryRevision)) fail(409, "请先载入节点及库存版本", "STATE_CONFLICT");
    const { node, read, version, inventory } = await this.#context(nodeId, body.inventoryRevision, signal);
    const inspection = await inspectControl(command, read);
    const { op } = command;
    const load = op === "configure" || op === "configure-soft" || op === "service-start" || op === "service-restart";
    const disk = load ? await inspectDisk(node, configBundleForNode(inventory, node), version, true, signal) : undefined;
    const candidateHash = previewHash([node, version, command, inspection.identity, disk?.guard]);
    let before = inspection.before;
    if (disk) {
      const { matched, include, files } = disk.report;
      const diff = files.filter(f => f.status !== "match");
      const info = matched ? "受管配置与库存一致" : "注意，磁盘与库存不一致，将使用磁盘上的配置";
      before += "\n" + info + " · 已核对 " + files.length + " 个文件";
      if (include === "invalid") before += "\n主文件的受管 Include 或 Device 声明异常";
      for (const f of diff) before += "\n" + f.path + (f.status === "missing" ? " 缺失" : " 内容不同");
    }
    return { node, read, version, before, candidateHash, checks: { disk: disk?.guard, binding: inspection.binding } };
  }

  async preview(nodeId: string, body: UnknownRecord, signal?: AbortSignal): Promise<BirdControlPreview> {
    const command = control(body, false);
    const { op, text, args } = command;
    const { node, version, before, candidateHash } = await this.#review(nodeId, body, command, signal);
    const previewId = randomUUID();
    this.#tickets.set(previewId, candidateHash);
    return {
      nodeId, nodeName: node.name, inventoryRevision: version, valid: true, previewId, candidateHash,
      op, command: text, ...(args.protocol && { protocolName: args.protocol }), checkedAt: new Date().toISOString(),
      risk: birdControls[op][2], before,
    };
  }

  async apply(nodeId: string, body: UnknownRecord): Promise<BirdControlReceipt> {
    const command = control(body, true);
    const { previewId, candidateHash } = body;
    if (typeof previewId !== "string" || typeof candidateHash !== "string"
      || this.#tickets.get(previewId) !== candidateHash) {
      fail(409, "操作预检缺失、已使用或已过期，请重新核对", "BIRD_PREVIEW_STALE");
    }
    return this.options.withNodeOperationLock(nodeId, async () => {
      // Bind both identities and the observed state. A long review may expire
      // while waiting for an Agent. Consume before dispatch even on timeout.
      const ctx = await this.#review(nodeId, body, command);
      if (ctx.candidateHash !== candidateHash || this.#tickets.get(previewId) !== candidateHash) {
        fail(409, "运行状态或操作内容已变化，请重新核对", "BIRD_PREVIEW_STALE");
      }
      this.#tickets.delete(previewId);
      return this.#execute(ctx.node, command, ctx.read, ctx.version, previewId, ctx.before, ctx.checks);
    });
  }

  async #execute(node: ManagedNode, command: BirdCommand<BirdControl>, read: Read, version: number, previewId: string, before: string, checks: BirdControlChecks) {
    const { op, text, args } = command;
    const output = readBirdAck(command, await this.#run(node, op, args, undefined, checks));
    const verified = await verifyControl(command, read, before);
    const { outcome, message } = verified;
    const target = args.protocol ? " " + args.protocol : "";
    this.options.addEvent(outcome === "verified" ? "success" : outcome === "accepted" ? "info" : "warning",
      node.name + " · " + birdControls[op][0] + target + " · " + message, node.id);
    return {
      nodeId: node.id, inventoryRevision: version, previewId, op, command: text, output, ...verified,
      ...(args.protocol && { protocolName: args.protocol }), checkedAt: new Date().toISOString(),
    };
  }
}
