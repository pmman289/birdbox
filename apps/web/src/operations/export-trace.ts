import { birdCommand } from "../../../../packages/contracts/src/bird-command.js";
import { safeBirdSymbol, type BirdOptions, type BirdProtocol, type BirdQueryResult } from "../../../../packages/contracts/src/bird-operations.js";
import { diagnosisTarget, routeAddress } from "../../../../packages/contracts/src/prefix-lookup.js";

export type RouteOpen = { kind: "query"; args: BirdOptions } | { kind: "trace"; peer: string };
export const stages = [
  ["local", "本地路由表", "精确前缀，包含备选路径"],
  ["preexport", "导出过滤前", "符合该协议导出条件的候选路径"],
  ["noexport", "导出过滤器拒绝", "仅显示被导出过滤器拒绝的路径"],
  ["export", "按当前策略导出", "重新按现行策略计算"],
  ["exported", "已导出记录", "BIRD 当前记录的导出状态"],
] as const;
export type Step = (typeof stages)[number][0];
export type Evidence = Partial<Record<Step, { command: string; result?: BirdQueryResult; error?: string }>>;
export type TraceRequest = { peer: string; target: string; channel: "ipv4" | "ipv6" };

export function traceRequest(peer: string, prefix: string): TraceRequest {
  peer = peer.trim();
  const parsed = diagnosisTarget(prefix);
  if (!safeBirdSymbol(peer)) throw new Error("请指定单个目标协议实例");
  if (!parsed?.prefix) throw new Error("请输入要核对的精确 IPv4 或 IPv6 前缀，包含掩码长度");
  if (routeAddress(prefix.trim().split("/")[0]!)?.address !== parsed.address) {
    throw new Error("前缀包含主机位，请核对是否为 " + parsed.prefix);
  }
  return { target: parsed.prefix, peer, channel: parsed.family };
}

export function traceQueries(request: TraceRequest, protocol: BirdProtocol) {
  if (protocol.name !== request.peer) throw new Error("返回的协议与目标不一致，请刷新核对");
  const channel = protocol.channels.find(c => c.name === request.channel);
  if (!channel) throw new Error("该协议没有报告 " + request.channel + " 单播通道，请核对地址族和运行状态");
  if (!safeBirdSymbol(channel.table) || channel.table === "---") {
    throw new Error("未取得通道对应的路由表，无法核对。请查看协议详情。");
  }
  const { target, peer } = request;
  const queries = stages.map(([step]) => {
    const args = { target, match: "exact", table: channel.table, verbose: "yes",
      ...(step !== "local" ? { view: step, peer, channel: channel.name } : {}) };
    return { step, ...birdCommand("routes", args) };
  });
  const ready = protocol.state === "up" && !protocol.disabled && /^up$/i.test(channel.state)
    && (!/^BGP$/i.test(protocol.type) || /^Established\b/i.test(protocol.info));
  return { channel, queries, ready };
}

/** Exact unicast queries cannot span tables or contain a different prefix.
 * Keep incompatible output visible as unknown instead of treating a header
 * or an error as evidence that a prefix was announced. */
export function validateTraceResult(result: BirdQueryResult, table: string, target: string) {
  if (result.truncated) throw new Error("精确查询的返回内容已截断");
  const lines = result.output.split("\n");
  if (lines.some(line => /^Table /.test(line) && line !== "Table " + table + ":")) {
    throw new Error("返回的路由表与协议通道不一致");
  }
  const records = lines.filter(line => /^[a-f\d:.]+\/\d+\s/i.test(line));
  if ((!result.empty && !records.length) || (result.empty && records.length)
    || records.some(line => diagnosisTarget(line.split(/\s/)[0]!)?.prefix !== target)) {
    throw new Error("无法核对返回的路由与目标前缀");
  }
}

export function explainExport(ready: boolean, evidence: Evidence) {
  const hit = (step: Step) => {
    const item = evidence[step];
    return !item?.result || item.error ? null : !item.result.empty;
  };
  const local = hit("local"), before = hit("preexport"), denied = hit("noexport");
  const policy = hit("export"), recorded = hit("exported");
  if (!ready) return "未确认目标协议和通道均已就绪。先查看邻接、协议详情和通道状态，再核对导出策略。";
  if ([local, before, denied, policy].includes(null)) return "部分关键查询未完成，无法判断前缀在哪一步消失。请先核对失败的查询。";
  if ((!local && (before || policy || denied || recorded)) || (!before && (policy || denied))) {
    return "各步结果不一致，采样期间路由可能变化。请核对通道和表，等路由稳定后重新查询。";
  }
  if (!local) return "通道路由表未找到这个精确前缀。请检查来源协议、导入策略和表间转发。";
  if (!before) return "本地有路由，但未进入导出过滤。请核对最佳路径、协议自身的导出限制和通道状态。";
  if (policy !== recorded && recorded !== null) {
    return "当前策略与已导出记录不一致。请核对最近的软重载、路由变化和通道导出状态。";
  }
  if (!policy && denied) return "导出过滤器拒绝了匹配路径，当前策略下未见可导出路径。请检查过滤规则与路由属性。";
  if (!policy) return "未见按当前策略导出的路径，也没有过滤器拒绝的证据。请核对路径选择和协议状态。";
  if (denied) return "有路径通过，也有路径被过滤器拒绝。请展开结果逐条对照来源和属性。";
  if (recorded === null) return "按当前策略存在可导出路径。未取得已导出记录，请核对 BIRD 版本及通道状态。";
  return "按当前策略存在可导出路径，BIRD 也有该前缀的导出记录。请在对端核对接收和导入策略。";
}
