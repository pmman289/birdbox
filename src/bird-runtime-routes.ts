import { shellSingleQuote } from "../packages/contracts/src/setup-command.js";
import { redactDiagnostic } from "./secret-redaction.js";
import type { AddressFamily, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { RouteDetail } from "../packages/contracts/src/api.js";
import { assertValidation, ipFamily, normalizeId, normalizeIPAddress, normalizeNode, normalizeOptionalName } from "./bird-normalize-common.js";
import { parseRouteDetails, parseRoutePath, type RoutePathEntry } from "./bird-runtime-parser.js";
import { executeNodeCommand, executeNodeRpc } from "./node-executor.js";

interface RouteInspectionOptions {
  signal?: AbortSignal;
  tableOnly?: boolean;
  target?: string;
  limit?: number;
  offset?: number;
  table?: string | null;
}

interface RouteInspectionResult {
  ok: boolean;
  family: AddressFamily;
  table: string | null;
  routes: RouteDetail[];
  truncated: boolean;
  limit: number;
  offset: number;
  error: string | null;
}

export interface RoutePathResult {
  status: "found" | "no_match" | "unparsed" | "failed";
  reachable: boolean;
  error: string | null;
  target: string;
  family: AddressFamily;
  table: string;
  routes: RoutePathEntry[];
  truncated: boolean;
  limit: number;
}


interface RouteQuery {
  table: string;
  limit: number;
  offset: number;
  target?: string;
  protocolName?: string;
  direction?: "import" | "export";
}

/** Stream only the selected route blocks. The private status file preserves
 * birdc's exit code on POSIX shells without pipefail. A SIGPIPE is expected
 * only if our filter has already found the first route of the following page. */
export function routePageCommand(node: ManagedNode, query: RouteQuery) {
  const terms = ["show route table", query.table];
  if (query.target) terms.push("for", query.target);
  if (query.protocolName) terms.push(query.direction === "export" ? "export" : "protocol", query.protocolName);
  terms.push("all");
  return pageBirdRouteOutput(node, terms.join(" "), query);
}

export function pageBirdRouteOutput(node: ManagedNode, text: string, query: Pick<RouteQuery, "offset" | "limit">, verbose = false) {
  return `umask 0077
page_dir=$(mktemp -d) || exit 1
cleanup_page() {
  rm -f "$page_dir/status" "$page_dir/more"
  rmdir "$page_dir"
}
trap cleanup_page 0
trap 'exit 1' 1 2 15
(
  status=0
  birdc -s '${node.socketPath}' ${verbose ? "-v " : ""}${shellSingleQuote(text)} 2>&1 || status=$?
  printf '%s\\n' "$status" > "$page_dir/status"
) | awk -v offset='${query.offset}' -v limit='${query.limit}' -v more="$page_dir/more" '
  BEGIN { if (offset > 0) print "---BIRDBOX-ROUTE-PAGED---" }
  {
    row = $0
    ${verbose ? `code = substr(row, 1, 5)
    row = substr(row, 6)
    if (row ~ /^Table / && offset > 0 && count <= offset) { tab = $0; next }
    header = (code == "1007-" || code == "     ") && row ~ /^[^[:space:]]/ && index(row, " [") > 0
    diagnostic = code ~ /^[89]/` : `sub(/^[0-9][0-9][0-9][0-9][- ]/, "", row)
    header = row ~ /^[[:space:]]*[[:xdigit:].:]+\\/[0-9]+(-[0-9]+)?[[:space:]]/`}
    if (header) {
      count += 1
      if (count > offset + limit) {
        print "---BIRDBOX-ROUTE-TRUNCATED---"
        print "1" > more
        exit
      }
    }
    if (count > offset && tab != "") { print tab; tab = "" }
    if (!count || count > offset || diagnostic) print
  }
' || exit 1
IFS= read -r status < "$page_dir/status" || exit 1
case "$status" in
  0) exit 0 ;;
  141) if [ -s "$page_dir/more" ]; then exit 0; fi ;;
  ''|*[!0-9]*) exit 1 ;;
esac
exit "$status"`;
}

async function readPage(node: ManagedNode, query: RouteQuery, signal?: AbortSignal, lookup = false) {
  const result = node.transport === "agent"
    ? await executeNodeRpc(node, "bird.routes", { socketPath: node.socketPath, ...query }, lookup ? 20_000 : 25_000, signal)
    : await executeNodeCommand(node, routePageCommand(node, query), {
      timeout: lookup ? 15_000 : 20_000, maxBuffer: lookup ? 512 * 1024 : 2 * 1024 * 1024, signal,
    });
  signal?.throwIfAborted();
  return result;
}

// A valid empty reply may contain a BIRD greeting, the requested table and
// the end-of-response code. An unknown format must not be reported as empty.
function lookupIssue(raw: string, table: string, parsed: { table: string | null; routes: RouteDetail[]; truncated: boolean }) {
  if (parsed.table && parsed.table !== table) return "返回的路由表与查询不一致，未采用该结果。";
  if (parsed.routes.length) return null;
  const unexpected = parsed.truncated || raw.split(/\r?\n/).some(input => {
    const line = input.replace(/^\d{4}[- ]/, "").trim();
    return !!line && !/^(?:BIRD\s+\S+\s+ready\.?|Table\s+[^:]+:|0000|Network not found\.?)$/i.test(line);
  });
  return unexpected ? "未能解析节点返回的路由内容，请核对 BIRD 版本和路由表输出。" : null;
}

export async function inspectProtocolRoutes(
  nodeInput: unknown,
  protocolNameInput: unknown,
  family: AddressFamily,
  direction: "import" | "export",
  options: RouteInspectionOptions = {},
): Promise<RouteInspectionResult> {
  options.signal?.throwIfAborted();
  const node = normalizeNode(nodeInput);
  const protocolName = normalizeId(protocolNameInput, "BGP 协议名称");
  assertValidation(family === "ipv4" || family === "ipv6", "路由地址族不合法");
  assertValidation(direction === "import" || direction === "export", "路由方向不合法");
  const { limit = 200, offset = 0, tableOnly = false } = options;
  assertValidation(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, "路由明细数量限制不合法");
  assertValidation(Number.isSafeInteger(offset) && offset >= 0 && offset <= 1_000_000, "路由明细偏移量不合法");
  assertValidation(typeof tableOnly === "boolean", "路由表查询方式不合法");
  const table = normalizeOptionalName(options.table, "Channel 路由表名称") ?? (family === "ipv4" ? "master4" : "master6");
  assertValidation(options.target === undefined || typeof options.target === "string", "查询目标必须是 IP 地址");
  const target = options.target?.trim();
  if (target) normalizeIPAddress(target, "查询目标", family === "ipv4" ? 4 : 6);
  const result = await readPage(node, {
    table, limit, offset, ...(target && { target }), ...(!tableOnly && { protocolName, direction }),
  }, options.signal);
  const parsed = parseRouteDetails(result.stdout, family, limit, offset);
  const issue = result.ok && target && !offset ? lookupIssue(result.stdout, table, parsed) : null;
  return {
    ok: result.ok && !issue, ...parsed, offset,
    error: result.ok ? issue : redactDiagnostic(result.stderr || result.stdout || "无法读取 BIRD 路由明细"),
  };
}

export async function inspectRoutePath(nodeInput: unknown, targetInput: unknown, signal?: AbortSignal): Promise<RoutePathResult> {
  signal?.throwIfAborted();
  const node = normalizeNode(nodeInput);
  const target = normalizeIPAddress(targetInput, "目标 IP 地址");
  const family: AddressFamily = ipFamily(target) === 4 ? "ipv4" : "ipv6";
  const table = family === "ipv4" ? "master4" : "master6";
  const limit = 16;
  const result = await readPage(node, { table, target, limit, offset: 0 }, signal, true);
  const parsed = parseRoutePath(result.stdout, family, limit);
  const issue = result.ok ? lookupIssue(result.stdout, table, parsed) : null;
  const status = !result.ok ? "failed" : issue ? "unparsed" : parsed.routes.length ? "found" : "no_match";
  return {
    status, reachable: status === "found", target, family, table,
    routes: status === "found" ? parsed.routes : [], truncated: parsed.truncated, limit,
    error: result.ok ? issue ?? (parsed.routes.length ? null : "路由表中没有到达该目标 IP 的路径")
      : redactDiagnostic(result.stderr || result.stdout || "无法读取 BIRD 路由"),
  };
}
