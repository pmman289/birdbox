import {
  birdChannels, birdControls, birdFields, birdQueries, birdSymbol, debugOptions, isBirdControl, isBirdQuery,
  isProtocolControl, mrtOptions, routeMatches, routeMaxPage, routePredicates, routeViews, safeBirdSymbol, symbolKinds,
  type BirdOperation, type BirdOptions,
} from "./bird-operations.js";

export class BirdInputError extends Error {}

// Only literals enter the parser. The controller also checks these with node:net.
function isIP(ip: string): 0 | 4 | 6 {
  if (ip.includes(":")) {
    if (!/^[0-9a-fA-F.:]+$/.test(ip)) return 0;
    try { new URL("http://[" + ip + "]/"); return 6; } catch { return 0; }
  }
  const parts = ip.split(".");
  return parts.length === 4 && parts.every(x => /^(?:0|[1-9]\d{0,2})$/.test(x) && Number(x) <= 255) ? 4 : 0;
}

export interface BirdCommand<Op extends BirdOperation = BirdOperation> {
  op: Op;
  args: BirdOptions;
  text: string;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new BirdInputError(message);
}

function integer(raw: string, min: number, max: number, field: string): void {
  check(/^(0|[1-9]\d{0,9})$/.test(raw) && Number(raw) >= min && Number(raw) <= max,
    field + "应为 " + min + " 到 " + max + " 之间的整数");
}

function choice(raw: string, allowed: readonly string[], field: string): string {
  check(allowed.includes(raw), field + "不合法");
  return raw;
}

function symbol(raw: string): string {
  check(safeBirdSymbol(raw), "请指定一个有效的 BIRD 标识符，不能使用 all 或通配符");
  return birdSymbol(raw);
}

// show protocols prints ipv4-mc, but channel_sym recognizes the
// IPV4_MC keyword. Keep the displayed name in the structured arguments.
function channelKeyword(raw: string): string {
  return choice(raw, birdChannels, "通道").replaceAll("-", "_");
}

function address(raw: string, mode: "ip" | "prefix" | "either" = "either"): string {
  const [ip, bits, extra] = raw.split("/");
  const family = ip && /^[a-fA-F0-9.:]+$/.test(ip) && isIP(ip);
  check(family && extra === undefined, "请输入有效的 IPv4 或 IPv6 地址或前缀");
  if (bits === undefined) check(mode !== "prefix", "精确匹配和子网查询需要 CIDR 前缀");
  else {
    check(mode !== "ip", "这里需要不带掩码的 IP 地址");
    integer(bits, 0, family === 4 ? 32 : 128, "前缀长度");
  }
  return raw;
}

function ospfId(raw: string): string {
  if (isIP(raw) !== 4) integer(raw, 0, 4294967295, "OSPF ID");
  return raw;
}

function predicate(kind: string, value: string): string {
  choice(kind, routePredicates, "路由条件");
  switch (kind) {
    case "as-path":
      integer(value, 1, 4294967295, "AS 号");
      return "where bgp_path ~ [= * " + value + " * =]";
    case "from": return "where from = " + address(value, "ip");
    case "preference":
      integer(value, 0, 65535, "Preference");
      return "where preference = " + value;
    default: {
      const fields = value.split(":");
      const large = kind === "large-community";
      check(fields.length === (large ? 3 : 2), large ? "大团体格式应为 AS:值:值" : "团体格式应为 AS:值");
      for (const field of fields) integer(field, 0, large ? 4294967295 : 65535, "团体字段");
      return "where (" + fields.join(",") + ") ~ " + (large ? "bgp_large_community" : "bgp_community");
    }
  }
}

function routeArguments(a: BirdOptions): string[] {
  const out: string[] = [];
  check(a.target || !a.match, "已指定匹配方式，请填写目标地址或前缀");
  if (a.target) {
    const match = choice(a.match ?? "for", routeMatches, "匹配方式");
    if (match !== "exact") out.push(match);
    out.push(address(a.target, match === "for" ? "either" : "prefix"));
  }
  check(!(a.channelTable && (a.table || a.view)), "独立通道表不能与路由表或导出视图同时查询");
  check(!a.channelTable || a.channel, "请选择要查询的通道");
  check(!!(a.channelTable || a.view) === !!a.peer && (!a.channel || a.peer), "请同时指定目标协议和导出视图或通道表");
  const peer = a.peer ? symbol(a.peer) + (a.channel ? "." + channelKeyword(a.channel) : "") : "";
  if (a.table) out.push("table", a.table === "all" ? "all" : symbol(a.table));
  if (a.channelTable) out.push(choice(a.channelTable, ["import", "export"], "通道表"), "table", peer);
  if (a.source) out.push("protocol", symbol(a.source));
  if (a.view) out.push(choice(a.view, routeViews, "导出视图"), peer);
  check(!!a.predicate === !!a.word && !(a.predicate && a.filter), "请选用一个命名过滤器或完整的一组筛选条件");
  if (a.filter) out.push("filter", symbol(a.filter));
  if (a.predicate) out.push(predicate(a.predicate, a.word!));
  check(!(a.filtered && (a.primary || a.view)), "被过滤的路由不能与最佳路由或导出视图组合");
  if (a.primary) out.push("primary");
  if (a.filtered) out.push("filtered");
  if (a.verbose) out.push("all");
  // Exact and longest matches skip the table-walk counters in rt_show().
  check(!a.summary || !a.target || a.match === "in", "路由统计仅支持整张表或前缀内所有路由，请切换匹配方式或选择路由明细");
  if (a.summary) out.push(choice(a.summary, ["stats", "count"], "统计方式"));
  if (a.page) {
    check(a.summary !== "count", "仅统计时不能翻页");
    integer(a.page, 1, routeMaxPage, "页码");
  }
  return out;
}

function commandArguments(op: BirdOperation, a: BirdOptions): string[] {
  const out: string[] = [];
  if (op === "routes") return routeArguments(a);
  if (op === "roa-check" || op === "aspa-check") {
    check(a.table, "请填写对应的验证表名称");
    const table = symbol(a.table);
    if (op === "roa-check") {
      check(a.target && a.asn, "请填写 CIDR 前缀及起源 AS 号");
      integer(a.asn, 1, 4294967295, "起源 AS 号");
      return [`(${table}, ${address(a.target, "prefix")}, ${a.asn})`];
    }
    check(a.path && a.direction, "请填写 AS 路径并选择验证方向");
    const path = a.path.split(",");
    check(path.length <= 24, "AS 路径最多 24 项");
    for (const asn of path) integer(asn, 1, 4294967295, "路径中的 AS 号");
    const chain = path.reverse().map(asn => ".prepend(" + asn + ")").join("");
    const upstream = choice(a.direction, ["upstream", "downstream"], "路径方向") === "upstream";
    return [`(${table}, +empty+${chain}, ${upstream})`];
  }
  if (op === "logs") {
    integer(a.lines ?? "100", 1, 500, "日志行数");
    return [a.lines ?? "100"];
  }
  if (isProtocolControl(op)) check(a.protocol, "请选择要操作的协议实例");
  const protocol = a.protocol && symbol(a.protocol);
  if (op === "debug" || op === "mrtdump") {
    const target = protocol + (a.channel ? "." + channelKeyword(a.channel) : "");
    check(a.mask, "请选择记录范围");
    if (a.mask === "off" || a.mask === "all") return [target, a.mask];
    const names = a.mask.split(",");
    check(new Set(names).size === names.length, "记录范围不能重复");
    for (const mask of names) {
      check(mask !== "off" && mask !== "all", "all 和 off 需要单独使用");
      choice(mask, op === "debug" ? debugOptions : mrtOptions, "记录范围");
    }
    return [target, "{ " + names.join(", ") + " }"];
  }
  if (a.timeout) {
    integer(a.timeout, 30, 3600, "自动撤销时间（秒）");
    out.push("timeout", a.timeout);
  }
  if (a.kind) {
    check(!a.name, "符号分类与单个符号不能同时查询");
    out.push(choice(a.kind, symbolKinds, "符号分类"));
  }
  if (a.name) out.push(symbol(a.name));
  if (op === "ospf-lsadb") {
    if (a.scope) out.push(choice(a.scope, ["global", "area", "link"], "LSA 范围"));
    check((a.scope === "area") === !!a.area, "选择区域范围后必须指定区域 ID");
    if (a.area) out.push(ospfId(a.area));
    if (a.type) {
      integer(a.type, 1, 65535, "LSA 类型");
      out.push("type", a.type);
    }
    if (a.lsid) out.push("lsid", ospfId(a.lsid));
    if (a.router === "self") out.push("self");
    else if (a.router) out.push("router", ospfId(a.router));
  }
  if (a.verbose && op !== "bfd") out.push("all");
  if (protocol) out.push(protocol);
  if (a.message) out.push('"' + a.message + '"');
  if (a.address) out.push("address", address(a.address));
  if (a.interface) {
    check(/^[a-zA-Z0-9_.:@-]{1,64}$/.test(a.interface), "请指定单个有效的网络接口名");
    if (op === "bfd") out.push("interface");
    out.push('"' + a.interface + '"');
  }
  if (op === "bfd") {
    if (a.family) out.push(choice(a.family, ["ipv4", "ipv6"], "地址族"));
    if (a.scope) out.push(choice(a.scope, ["direct", "multihop"], "BFD 模式"));
    if (a.verbose) out.push("all");
  }
  return out;
}

export function validBirdMessage(text: string): boolean {
  return text.trim() === text && /^[\p{L}\p{N} ._:/()#，。、（）-]+$/u.test(text)
    && new TextEncoder().encode(text).length <= 128;
}

/** Keep both caller-controlled text and unrecognized fields out of transport commands. */
export function birdCommand<Op extends BirdOperation>(op: Op, raw: unknown = {}): BirdCommand<Op> {
  check(isBirdQuery(op) || isBirdControl(op), "不支持的 BIRD 操作");
  check(raw && typeof raw === "object" && !Array.isArray(raw), "BIRD 参数必须是对象");
  const input = raw as Record<string, unknown>;
  const args: BirdOptions = {};
  const fields = birdFields(op);
  for (const key of fields) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    check(typeof value === "string", "BIRD 参数必须是文本");
    if (key === "message") {
      check(validBirdMessage(value), "维护说明应为 1–128 字节，可使用中英文、数字、空格及常用标点");
    } else check(/^[\x21-\x7e]{1,128}$/.test(value), "BIRD 参数缺失、过长或包含无效字符");
    if (["verbose", "primary", "filtered"].includes(key)) check(value === "yes", "标志参数不合法");
    args[key] = value;
  }
  check(Object.keys(input).length === Object.keys(args).length, "包含该操作不支持的参数");
  const prefix = isBirdControl(op) ? birdControls[op][1] : birdQueries[op as keyof typeof birdQueries][1];
  const text = [prefix, ...commandArguments(op, args)].join(" ");
  check(text.length <= 480, "BIRD 命令过长，请减少条件");
  return { op, args, text };
}
