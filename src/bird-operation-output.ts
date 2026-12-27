import {
  isServiceOperation, type BirdControl, type BirdProtocol, type BirdQuery, type BirdQueryResult,
} from "../packages/contracts/src/bird-operations.js";
import type { BirdCommand } from "./bird-operation-command.js";
import { incompatibleBirdDaemon } from "./bird-runtime-inspection.js";
import { fail } from "./errors.js";
import type { NodeCommandResult } from "./node-executor.js";
import { redactConfig, redactDiagnostic } from "./secret-redaction.js";

const greeting = /^(?:0001[ -])?BIRD \d+\.\S+ ready\.?\s*$/i;
const continuation = /^(?:\d{4}[- ]| {5})/;
const pageMarker = "---BIRDBOX-ROUTE-PAGED---";
const moreMarker = "---BIRDBOX-ROUTE-TRUNCATED---";

function clean(text: string): string {
  return redactDiagnostic(redactConfig(text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")));
}

export function birdFailure(result: NodeCommandResult, fallback: string): never {
  const detail = clean(result.stderr || result.stdout || fallback).trim().slice(0, 1400);
  switch (result.code) {
    case "OUTPUT_LIMIT": case "ERR_CHILD_PROCESS_STDIO_MAXBUFFER":
      fail(502, "设备输出超过限制，请缩小查询范围或改用计数", "BIRD_OUTPUT_LIMIT");
    case "TIMEOUT": case "AGENT_TIMEOUT": case "ETIMEDOUT":
      fail(504, "节点响应超时，请核对节点状态", "BIRD_TIMEOUT");
    case "BIRD_TRANSACTION_BUSY":
      fail(409, "节点配置事务正在进行，请稍候重试", "BIRD_TRANSACTION_BUSY");
    case "BIRD_FILES_CHANGED": case "BIRD_CONFIG_BUSY": case "BIRD_SERVICE_UNBOUND":
      fail(409, detail, result.code);
    default:
      fail(502, detail, "BIRD_OPERATION_FAILED");
  }
}

function cliOutput(raw: string): string {
  return raw.split("\n").filter(line => !greeting.test(line) && line !== "0000" && line !== "0000 ")
    .map(line => line.replace(continuation, "")).join("\n").trim();
}

// BIRD suppresses repeated numeric codes. In verbose birdc, such rows start
// with five spaces. Headers and channel blocks still have a distinct shape.
export function parseBirdProtocols(text: string): BirdProtocol[] {
  const protocols: BirdProtocol[] = [];
  let current: BirdProtocol | undefined;
  let channel: BirdProtocol["channels"][number] | undefined;
  let code: string | undefined;
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    // Only a protocol row (1002) starts a new block. A description or
    // maintenance message can itself contain text resembling such a row.
    const prefix = continuation.exec(raw)?.[0];
    if (prefix && prefix !== "     ") code = prefix.slice(0, 4);
    const row = prefix ? raw.slice(5) : raw;
    const line = row.trim();
    const protocolRow = !!prefix && code === "1002" && !!line;
    const header = (protocolRow || (!prefix && !/^\s/.test(raw))) && /^(\S+)\s+(\S+)\s+(\S+)\s+(up|down|flush|start|stop|\?{3})\s+(\S+(?:[ \t]+\d{2}:\d{2}:\d{2}(?:\.\d+)?)?)(?:\s+(.*))?$/i.exec(line);
    if (protocolRow && !header) fail(502, "协议清单中存在无法识别的实例，请核对节点输出", "BIRD_REPLY_INCOMPLETE");
    if (header) {
      const [, name, type, table, state, since, info = ""] = header;
      if (seen.has(name!)) fail(502, "协议清单中出现重复实例，请重新查询", "BIRD_REPLY_INCOMPLETE");
      seen.add(name!);
      current = {
        name: name!, type: type!, table: table!, state: state!.toLowerCase(), since: since!, info,
        disabled: /\b(?:admin down|disabled)\b/i.test(info), channels: [],
      };
      protocols.push(current);
      channel = undefined;
      continue;
    }
    if (!current) continue;
    const session = /^BGP$/i.test(current.type) ? /^BGP state:\s*(\S.*)$/i.exec(line)
      : /^RPKI$/i.test(current.type) ? /^Status:\s*(\S.*)$/i.exec(line) : null;
    if (session) {
      // The protocol process may remain up while its cache or peer is
      // reconnecting. Some builds print this only in the detail block.
      const state = session[1]!;
      if (!current.info.startsWith(state)) current.info = state;
      continue;
    }
    const sub = /^Channel\s+(\S+)$/i.exec(line);
    if (sub) {
      channel = { name: sub[1]!, state: "", table: "", imported: null, exported: null, filtered: null };
      current.channels.push(channel);
      continue;
    }
    if (!channel) continue;
    if (/^State:\s+/i.test(line)) channel.state = line.slice(6).trim();
    if (/^Table:\s+/i.test(line)) channel.table = line.slice(6).trim();
    const counts = /^Routes:\s+(\d+) imported, (?:(\d+) filtered, )?(\d+) exported/i.exec(line);
    if (counts) {
      channel.imported = Number(counts[1]);
      channel.filtered = counts[2] === undefined ? null : Number(counts[2]);
      channel.exported = Number(counts[3]);
    }
  }
  return protocols;
}

export function serviceState(output: string): Record<string, string> {
  return Object.fromEntries(output.split("\n").flatMap(line => {
    const field = /^([A-Za-z]+)=(.*)$/.exec(line);
    return field ? [[field[1]!, field[2]!]] : [];
  }));
}

function assertDaemonVersion(raw: string) {
  if (incompatibleBirdDaemon(raw)) fail(409, "该节点运行的不是 BIRD 2，请先核对控制 Socket", "BIRD_VERSION_MISMATCH");
}

function commandError(raw: string) {
  // A per-protocol 8006 may be followed by an invisible 0000 and exit 0.
  const issue = /^[89]\d{3}[- ](.*)$/m.exec(raw);
  if (issue) fail(502, issue[1]?.slice(0, 1200) || "BIRD 拒绝了命令", "BIRD_COMMAND_REJECTED");
}

export function readBirdResult(
  nodeId: string, revision: number, command: BirdCommand<BirdQuery>, result: NodeCommandResult,
): BirdQueryResult {
  const { op, text, args } = command;
  const raw = clean(result.stdout);
  const service = isServiceOperation(op);
  const cli = !service && op !== "disk-check";
  const paged = op === "routes" && args.summary !== "count";
  const pageLines = paged ? raw.split("\n").filter(line => line !== moreMarker && line !== pageMarker).join("\n") : raw;
  const noMatch = op === "routes" && !!args.target && /^Network not found\.?$/i.test(cliOutput(pageLines))
    && !result.stderr && (result.ok || [1, "1", undefined].includes(result.code));
  if (!result.ok && !noMatch) birdFailure(result, "无法查询 BIRD 节点");
  if (cli) {
    assertDaemonVersion(raw);
    if (!noMatch) commandError(raw);
    if (!raw.trim() || /^\?\?\? </m.test(raw)) fail(502, "设备没有返回完整的 BIRD 响应，请缩小查询范围或核对设备", "BIRD_REPLY_INCOMPLETE");
  }
  let output = cli ? cliOutput(pageLines) : raw.trim();
  const truncated = paged && raw.trimEnd().endsWith(moreMarker);
  if (op === "routes" && !noMatch) {
    if (args.table && args.table !== "all") {
      for (const line of output.split("\n")) {
        const table = /^Table (.+):$/.exec(line)?.[1] ?? /^\d+ of \d+ routes for \d+ networks in table (.+)$/.exec(line)?.[1];
        if (table && table !== args.table) fail(502, "返回的路由表与查询目标不一致，请刷新后核对", "BIRD_REPLY_INCOMPLETE");
      }
    }
    const counts = /^(?:Total: )?\d+ of \d+ routes for \d+ networks\b/m.test(output);
    const record = /^(?!\s).+ \[.+\]|^[0-9a-f:.]+\/\d+(?:-\d+)?(?:\s|$)/im.test(output);
    const headers = output.split("\n").every(line => !line || /^Table .+:$/.test(line));
    if ((args.summary === "count" && !counts) || (truncated && !record)
      || (!counts && !record && (!headers || !raw.split("\n").some(line => greeting.test(line))))) {
      fail(502, "路由查询回执不完整，请缩小范围并核对节点状态", "BIRD_REPLY_INCOMPLETE");
    }
  }
  if (op === "roa-check" || op === "aspa-check") {
    // BIRD 2.17 prints an enum type tag in hex and its decimal value.
    const group = op === "roa-check" ? "ROA" : "ASPA";
    const type = op === "roa-check" ? "34" : "35";
    const match = /^\(enum ([\da-f]+)\)([012])$/i.exec(output);
    const verdict = match && match[1] === type ? ["UNKNOWN", "VALID", "INVALID"][Number(match[2])]
      : ["UNKNOWN", "VALID", "INVALID"].find(item => output === group + "_" + item);
    if (!verdict || !/^0023[ -]/m.test(raw)) fail(502, "无法识别 " + group + " 验证结果，请检查版本、验证表与模块", "BIRD_REPLY_INCOMPLETE");
    const label = verdict === "VALID" ? "有效" : verdict === "INVALID" ? "无效" : "未知，请核对表、地址族和验证数据";
    output = group + "_" + verdict + " · " + label + "\n" + output;
  }
  if (op === "config-check" && !/^0020[ -]/m.test(raw) && !/Configuration OK/i.test(output)) {
    fail(502, output.slice(0, 800) || "未收到配置检查回执", "BIRD_REPLY_INCOMPLETE");
  }
  if (op === "status" && !/^Router ID is /mi.test(output)) fail(502, "未收到守护进程状态", "BIRD_REPLY_INCOMPLETE");
  if (op === "config-status" && !/Daemon is up|Reconfiguration|Shutdown in progress|Configuration unconfirmed/i.test(output)) {
    fail(502, "无法识别 BIRD 配置状态", "BIRD_REPLY_INCOMPLETE");
  }
  if (op === "service-status") {
    const state = serviceState(output);
    if (!state.Unit || state.LoadState !== "loaded" || !state.ActiveState) {
      fail(502, "BIRD 服务未加载或状态不可读，请检查服务绑定", "BIRD_SERVICE_UNAVAILABLE");
    }
  }
  if (op === "disk-check") output = ["磁盘配置语法检查通过", output, clean(result.stderr)].filter(Boolean).join("\n");
  const response: BirdQueryResult = {
    nodeId, inventoryRevision: revision, op, command: text, checkedAt: new Date().toISOString(),
    output, truncated, empty: !output || noMatch || (paged && output.split("\n").every(line => !line.trim() || /^Table .+:$/.test(line.trim()))),
    ...(paged && { page: Number(args.page ?? 1) }),
  };
  if (op === "protocols" || op === "details") {
    response.protocols = parseBirdProtocols(raw);
    if (output && !response.protocols.length && !/^Name\s+Proto[^\n]*$/i.test(output)) {
      fail(502, "无法解析节点返回的协议列表", "BIRD_REPLY_INCOMPLETE");
    }
    response.empty = response.protocols.length === 0;
    if (args.protocol && (response.protocols.length !== 1 || response.protocols[0]?.name !== args.protocol)) {
      fail(409, "实际返回的协议与目标不一致，请刷新列表", "BIRD_PROTOCOL_MISMATCH");
    }
  }
  if (op === "symbols") {
    response.symbols = output.split("\n").flatMap(line => {
      const match = /^([A-Za-z0-9_.:-]+)\s+(.+)$/.exec(line.trim());
      return match ? [{ name: match[1]!, kind: match[2]! }] : [];
    });
  }
  return response;
}

const controlCodes: Partial<Record<BirdControl, number[]>> = {
  enable: [10, 11], disable: [8, 9], restart: [12], reload: [15], "reload-in": [15], "reload-out": [15],
  configure: [3, 4, 5], "configure-soft": [3, 4, 5], "configure-confirm": [18], "configure-undo": [3, 4, 5, 17],
  down: [7], "graceful-restart": [25],
};

export function readBirdAck(command: BirdCommand<BirdControl>, result: NodeCommandResult): string {
  const { op, args } = command;
  if (!result.ok) birdFailure(result, "设备未完成 BIRD 操作");
  const raw = clean(result.stdout);
  if (isServiceOperation(op)) return raw;
  assertDaemonVersion(raw);
  commandError(raw);
  const output = cliOutput(raw);
  const expected = controlCodes[op];
  const lines = raw.split("\n");
  if (lines.some(line => /^00(?:06|19)[- ]/.test(line))) {
    fail(409, output || "当前没有可执行的配置变更", "BIRD_NOT_APPLIED");
  }
  if (expected) {
    const receipts = lines.filter(line => /^\d{4}[- ]/.test(line) && expected.includes(Number(line.slice(0, 4))));
    if (!receipts.length && (op === "restart" || op.startsWith("reload")) && args.protocol
      && lines.some(line => /^0008[- ]/.test(line) && line.slice(5).startsWith(args.protocol + ":"))) {
      fail(409, "目标协议已停用，本次操作未执行。如需恢复，请选择启用协议。", "BIRD_NOT_APPLIED");
    }
    if (receipts.length !== 1 || (args.protocol && !receipts[0]!.slice(5).startsWith(args.protocol + ":"))) {
      fail(502, "未取得目标操作的有效回执，请先核对实际状态。" + output.slice(0, 500), "BIRD_ACK_MISSING");
    }
    if (args.timeout && !/^0022[- ]Undo scheduled /m.test(raw)) {
      fail(502, "未收到自动撤销计时回执，请立即核对配置状态", "BIRD_ACK_MISSING");
    }
  } else if (!lines.some(line => greeting.test(line))) {
    // Debug/MRT toggles have no printable return value before the final 0000.
    fail(502, "未取得 BIRD 响应，请核对节点日志", "BIRD_ACK_MISSING");
  }
  return output;
}
