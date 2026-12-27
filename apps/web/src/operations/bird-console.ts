import { birdCommand } from "../../../../packages/contracts/src/bird-command.js";
import {
  birdControls, birdFields, birdQueries, routeViews, symbolKinds,
  type BirdOperation, type BirdOptions,
} from "../../../../packages/contracts/src/bird-operations.js";

export const catalog = Object.entries({ ...birdQueries, ...birdControls })
  .map(([op, [label, prefix]]) => ({ op: op as BirdOperation, label, prefix }))
  .sort((a, b) => b.prefix.length - a.prefix.length);

function invalid(message = "无法识别这一组合。请使用表单，或按下方示例输入完整命令。"): never {
  throw new Error(message);
}

function unquote(value: string): string {
  return /^'[^']+'$/.test(value) || /^"[^"]+"$/.test(value) ? value.slice(1, -1) : value;
}

// This input is a local shortcut for the form fields. Only operation IDs and
// validated individual arguments can leave the browser.
export function parseCommand(line: string) {
  if (line.length > 500 || /[\x00-\x1f\x7f;`$\\|&]/.test(line)) invalid("只支持一条 BIRD 命令。");
  const entry = line.trim().replace(/^birdc +/i, "").replace(/^(eval +(roa_check|aspa_check))\(/i, "$1 (")
    .replace(/"[^"]*"| +/g, part => part.startsWith('"') ? part : " ");
  const lower = entry.toLowerCase();
  const match = catalog.find(row => lower === row.prefix || lower.startsWith(row.prefix + " "));
  if (!match) invalid("找不到该命令。请输入支持的完整命令，不支持缩写或 shell。");
  const { op, prefix } = match;
  const args: BirdOptions = {};
  const remaining = entry.slice(prefix.length).trim();
  const tokens = remaining ? remaining.split(" ") : [];
  const take = () => tokens.shift() ?? invalid("缺少参数，请补充命令。");
  const put = (key: string, value: string) => {
    if (Object.hasOwn(args, key)) invalid("同一条件不可重复指定。");
    args[key] = value;
  };
  function protocol(key: string, target: string) {
    const parts = /^('[^']+'|[a-zA-Z0-9_]+)(?:\.([a-z0-9_-]+))?$/.exec(target);
    if (!parts) invalid("含标点的实例名请用单引号括起。");
    put(key, unquote(parts[1]!));
    if (parts[2]) put("channel", parts[2].replaceAll("_", "-"));
  }
  const expect = (word: string) => { if (take() !== word) invalid(); };

  function predicate() {
    const field = take();
    if (field === "bgp_path") {
      expect("~"); expect("[="); expect("*");
      put("predicate", "as-path"); put("word", take());
      expect("*"); expect("=]");
    } else if (field === "preference" || field === "from") {
      expect("="); put("predicate", field); put("word", take());
    } else if (/^\(\d+,\d+(?:,\d+)?\)$/.test(field)) {
      expect("~");
      const name = take();
      if (name !== "bgp_community" && name !== "bgp_large_community") invalid();
      put("predicate", name === "bgp_community" ? "community" : "large-community");
      put("word", field.slice(1, -1).replaceAll(",", ":"));
    } else invalid("此处可用 AS 路径、团体、来源地址、优先级条件或命名过滤器。");
  }

  if (op === "roa-check" || op === "aspa-check") {
    const fields = /^\(\s*([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,\s]+)\s*\)$/.exec(remaining);
    if (!fields) invalid("请使用三参数的认证查询，或改用常用工具填写条件。");
    put("table", unquote(fields[1]!));
    if (op === "roa-check") {
      put("target", fields[2]!); put("asn", fields[3]!);
    } else {
      const [, , path, direction] = fields;
      if (!/^\+empty\+(?:\.prepend\(\d+\))+$/.test(path!) || (direction !== "true" && direction !== "false")) invalid();
      put("path", Array.from(path!.matchAll(/\.prepend\((\d+)\)/g), m => m[1]).reverse().join(","));
      put("direction", direction === "true" ? "upstream" : "downstream");
    }
    tokens.length = 0;
  } else if (op === "enable" || op === "disable" || op === "restart") {
    protocol("protocol", take());
    const reason = tokens.join(" ");
    if (reason) {
      if (!/^"[^"]+"$/.test(reason)) invalid("请用双引号括起维护说明。");
      put("message", unquote(reason));
    }
    tokens.length = 0;
  } else if (op === "routes") {
    while (tokens.length) {
      const key = take();
      if (key === "for" || key === "in") { put("match", key); put("target", take()); }
      else if (key.includes("/")) { put("match", "exact"); put("target", key); }
      else if (key === "table" || key === "filter") put(key, unquote(take()));
      else if (key === "protocol") put("source", unquote(take()));
      else if ((key === "import" || key === "export") && tokens[0] === "table") {
        take(); put("channelTable", key); protocol("peer", take());
      } else if (routeViews.some(view => view === key)) {
        put("view", key); protocol("peer", take());
      } else if (key === "all" || key === "primary" || key === "filtered") put(key === "all" ? "verbose" : key, "yes");
      else if (key === "count" || key === "stats") put("summary", key);
      else if (key === "where") predicate();
      else invalid();
    }
  } else if (op === "debug" || op === "mrtdump") {
    protocol("protocol", take());
    const mask = tokens.join("");
    if (!/^(?:all|off|\{[a-z]+(?:,[a-z]+)*\})$/.test(mask)) invalid("请指定 all、off 或调试范围，例如 { states, events }。");
    put("mask", mask.replace(/[{}]/g, ""));
    tokens.length = 0;
  } else if (op === "configure" || op === "configure-soft") {
    if (tokens.length) { expect("timeout"); put("timeout", take()); }
  } else if (op === "symbols" || op === "mpls") {
    if (tokens.length) {
      const raw = take();
      put(op === "symbols" && symbolKinds.some(kind => kind === raw) ? "kind" : "name", unquote(raw));
    }
  } else if (op === "logs") {
    if (tokens.length) put("lines", take());
  } else if (birdFields(op).includes("protocol")) {
    while (tokens.length) {
      const word = take();
      if (word === "all" && birdFields(op).includes("verbose")) put("verbose", "yes");
      else if (op === "bfd" && ["direct", "multihop"].includes(word)) put("scope", word);
      else if (op === "bfd" && ["ipv4", "ipv6"].includes(word)) put("family", word);
      else if (op === "bfd" && ["interface", "address"].includes(word)) put(word, unquote(take()));
      else if (op === "ospf-lsadb" && ["link", "global", "area"].includes(word)) {
        put("scope", word);
        if (word === "area") put("area", take());
      } else if (op === "ospf-lsadb" && ["router", "lsid", "type"].includes(word)) put(word, take());
      else if (op === "ospf-lsadb" && word === "self") put("router", word);
      else if (word.startsWith('"') && birdFields(op).includes("interface")) put("interface", unquote(word));
      else put("protocol", unquote(word));
    }
  }
  if (tokens.length) invalid("存在多余参数，请核对命令。");
  return birdCommand(op, args);
}
