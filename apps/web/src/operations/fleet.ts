import type { BirdOptions, BirdQuery, BirdQueryResult } from "@birdbox/contracts/bird-operations";
import { dateText, problem, queryBird, type BirdTarget } from "./bird-client";
import { fileStatus, includeStatus, readFiles } from "./config-client";
import { daemonInfo, protocolState } from "./presentation";

export interface Inspection {
  op: BirdQuery | "check" | "files";
  args: BirdOptions;
  title: string;
}

export interface InspectionRow {
  status: "waiting" | "reading" | "done" | "attention" | "partial" | "error" | "canceled";
  target: BirdTarget;
  summary: string;
  details: string;
  checked: string;
  protocol?: string;
}

function output(result: BirdQueryResult) {
  return result.command + (result.page ? " · 第 " + result.page + " 页" : "") + " · " + dateText(result.checkedAt, true)
    + "\n" + (result.output || "没有匹配记录") + (result.truncated ? "\n还有后续路由" : "");
}

export async function inspectNode(target: BirdTarget, task: Inspection, signal: AbortSignal): Promise<InspectionRow> {
  let summary = "";
  let warning = false;
  let incomplete: "partial" | "error" | undefined;
  let details = "";
  let checked = "";
  let protocol: string | undefined;
  if (task.op === "files") {
    const result = await readFiles(target, signal);
    checked = result.checkedAt;
    warning = !result.matched;
    summary = includeStatus[result.include] + " · " + result.files.filter(row => row.status === "match").length + "/" + result.files.length + " 文件一致";
    details = result.files.map(row => fileStatus[row.status] + " · " + row.path).join("\n");
  } else if (task.op === "check") {
    // Keep each observation even when a different check fails. Read in
    // sequence so three active nodes still mean at most three requests.
    const notes: string[] = [];
    const failures: string[] = [];
    const blocks: string[] = [];
    async function read(op: "status" | "config-status" | "details", label: string) {
      signal.throwIfAborted();
      try {
        const result = await queryBird(target, op, {}, signal);
        checked = result.checkedAt;
        blocks.push(output(result));
        return result;
      } catch (error) {
        signal.throwIfAborted();
        failures.push(label + "未获取");
        blocks.push(label + "未获取 · " + problem(error));
        return null;
      }
    }
    const status = await read("status", "进程状态");
    if (status) {
      const info = daemonInfo(status.output);
      notes.push("BIRD " + (info.version || "版本未知"));
      if (info.router !== target.node.routerId) { notes.push("Router ID 不符"); warning = true; }
      if (!info.running) { notes.push("进程状态有变化"); warning = true; }
    }
    const config = await read("config-status", "配置状态");
    if (config) {
      const info = daemonInfo(config.output);
      if (info.unconfirmed || !info.running) {
        notes.push(info.unconfirmed ? "待确认" : "配置状态有变化");
        warning = true;
      }
    }
    const list = await read("details", "协议列表");
    if (list) {
      const rows = list.protocols!;
      const abnormal = rows.filter(item => protocolState(item) === "attention");
      const stopped = rows.filter(item => item.disabled).length;
      if (abnormal.length) { protocol = abnormal[0]!.name; warning = true; }
      notes.push(rows.length + " 个协议", abnormal.length + " 需关注");
      if (stopped) notes.push(stopped + " 已停用");
    }
    summary = [...failures, ...notes].join(" · ");
    details = blocks.join("\n\n");
    if (failures.length) incomplete = failures.length === 3 ? "error" : "partial";
  } else {
    const result = await queryBird(target, task.op, task.args, signal);
    checked = result.checkedAt;
    details = output(result);
    const line = result.output.split("\n").find(value => value.trim() && !/^Table .*:$/.test(value));
    summary = result.empty ? "无匹配记录" : (line?.slice(0, 104) || "查询完成") + (result.truncated ? " · 还有后续路由" : "");
    warning = (task.op === "config-status" && daemonInfo(result.output).unconfirmed)
      || (task.op === "service-status" && !/^ActiveState=active$/m.test(result.output));
  }
  // Bound retained output across a large fleet while keeping the exact
  // command and time. Detailed per-node queries have their own limits.
  if (details.length > 65_536) details = details.slice(0, 65_536) + "\n… 输出过长，已截断。请在节点内查询。";
  return { target, status: incomplete ?? (warning ? "attention" : "done"), summary, details, checked, protocol };
}
