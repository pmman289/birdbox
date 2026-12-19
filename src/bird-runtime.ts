import { ACTIVE_BIRD_INCLUDE_AWK, activeDeviceCheckCommand, includeChecks, validateManagedPaths } from "./bird-include.js";
export { ACTIVE_BIRD_INCLUDE_AWK, ACTIVE_BIRD_DEVICE_AWK } from "./bird-include.js";
import { APPLY_NOT_STARTED, birdFileTransaction, markDeploymentStaged, pruneStagedVersions, versionName } from "./bird-file-transaction.js";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";

import type { AddressFamily, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { NodeRuntime, RouteDetail, OspfProtocolRuntime, OspfRuntimeResult, OspfNeighborRuntime } from "../packages/contracts/src/api.js";
import { parseOspfProtocolRuntime } from "./ospf-runtime-details.js";
import {
  RUNTIME,
  activeConfigPath,
  assertValidation,
  normalizeId,
  normalizeIPAddress,
  normalizeNode,
  normalizeOptionalName,
} from "./bird-normalize-common.js";
import { extractProtocolDetails, parseProtocolStatuses, parseRouteDetails, parseRoutePath, type RoutePathEntry } from "./bird-runtime-parser.js";
import { configBundle, configResourcePath, type NodeConfigBundle } from "./config-bundle.js";
import {
  executeNodeRpc,
  executeNodeCommand,
  type NodeCommandResult,
} from "./node-executor.js";

export { configureManagedSsh, executeNodeCommand, executeNodeRpc } from "./node-executor.js";
export { configureAgentBroker } from "./node-executor.js";
export type { NodeCommandResult, NodeExecutorOptions } from "./node-executor.js";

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

export type { OspfRuntimeResult, OspfNeighborRuntime, OspfRouteRuntime } from "../packages/contracts/src/api.js";

export interface RoutePathResult {
  reachable: boolean;
  error: string | null;
  target: string;
  family: AddressFamily;
  table: string;
  routes: RoutePathEntry[];
  truncated: boolean;
  limit: number;
}

export interface ProtocolDetailsResult {
  ok: boolean;
  output: string;
  error: string | null;
}

// OpenWrt BusyBox images may omit the stat applet. Keep ownership discovery
// numeric so resource deployment can still use chgrp with the socket GID.
const REMOTE_FILE_GID_HELPER = `
file_gid() {
  if command -v stat >/dev/null 2>&1; then
    stat -c '%g' "$1"
  else
    LC_ALL=C ls -ldn "$1" | awk 'NR == 1 { print $4; exit }'
  fi
}
`.trim();

export const runOnNode = executeNodeCommand;

export async function inspectNode(nodeInput: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<NodeRuntime> {
  const node = normalizeNode(nodeInput);
  const boundedTimeout = Math.max(250, Math.min(timeoutMs, 120_000));
  const command = `
version=$(bird --version 2>&1); version_status=$?
if [ -S '${node.socketPath}' ]; then
  protocols=$(birdc -s '${node.socketPath}' -v 'show protocols all' 2>&1); protocol_status=$?
else
  protocols='BIRD 控制 Socket 不存在'; protocol_status=1
fi
printf '%s\\n---BIRDBOX---\\n%s\\n---BIRDBOX-STATUS---\\nversion=%s\\nprotocols=%s\\n' "$version" "$protocols" "$version_status" "$protocol_status"
[ "$version_status" -eq 0 ] && [ "$protocol_status" -eq 0 ]
`.trim();
  const result = node.transport === "agent"
    ? await executeNodeRpc(node, "bird.inspect", { socketPath: node.socketPath }, boundedTimeout, signal)
    : await executeNodeCommand(node, command, { timeout: Math.min(boundedTimeout, 12_000), signal });
  const [payload = ""] = result.stdout.split("---BIRDBOX-STATUS---");
  const [version = "", raw = ""] = payload.split("---BIRDBOX---");
  const diagnostic = [result.stderr, raw]
    .map((value) => value.trim())
    .filter(Boolean)
    .join("\n");
  return {
    nodeId: node.id,
    reachable: result.ok,
    bird2: /BIRD version 2\./.test(version),
    version: version.trim() || null,
    protocols: parseProtocolStatuses(raw),
    error: result.ok ? null : (diagnostic || "节点不可达"),
    raw: raw.trim(),
  };
}

/** Read the verbose BIRD details for one configured protocol. */
export async function inspectProtocolDetails(nodeInput: unknown, protocolNameInput: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<ProtocolDetailsResult> {
  const node = normalizeNode(nodeInput);
  const protocolName = normalizeId(protocolNameInput, "BGP 协议名称");
  if (node.transport === "agent") {
    const result = await executeNodeRpc(node, "bird.protocol", {
      socketPath: node.socketPath,
      protocolName,
    }, timeoutMs, signal);
    return {
      ok: result.ok,
      output: extractProtocolDetails(result.stdout, protocolName),
      error: result.ok ? null : (result.stderr || result.stdout || "无法读取 BIRD 协议详情"),
    };
  }
  const result = await executeNodeCommand(
    node,
    `birdc -s '${node.socketPath}' -v 'show protocols all "${protocolName}"' 2>&1`,
    { timeout: Math.min(timeoutMs, 15_000), maxBuffer: 512 * 1024, signal },
  );
  return {
    ok: result.ok,
    output: extractProtocolDetails(result.stdout, protocolName),
    error: result.ok ? null : (result.stderr || result.stdout || "无法读取 BIRD 协议详情"),
  };
}

export function parseOspfSectionByTable(raw: string, protocolName: string): { state: string | null; neighbors: number } {
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `${protocolName}:`);
  if (start < 0) return { state: null, neighbors: 0 };
  const rows: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\S.*:\s*$/.test(line)) break;
    rows.push(line);
  }
  const states = rows
    .map((line) => line.trim().match(/^\S+\s+\d+\s+(\S+)/)?.[1] ?? "")
    .filter(Boolean);
  const full = states.filter((value) => value.toLowerCase().startsWith("full")).length;
  return { state: states[0] ?? null, neighbors: full || states.length };
}

export function parseOspfNeighborDetails(raw: string, protocolName: string, version: "ospfv2" | "ospfv3"): OspfNeighborRuntime[] {
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `${protocolName}:`);
  if (start < 0) return [];
  const neighbors: OspfNeighborRuntime[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\S.*:\s*$/.test(line)) break;
    const fields = line.trim().split(/\s+/);
    if (fields.length < 6 || fields[0] === "Router" || fields[0] === "---") continue;
    const [routerId, priority, state, deadTime, interfaceName, address] = fields;
    if (!routerId || !state || !interfaceName || !address) continue;
    neighbors.push({
      version,
      routerId,
      priority: /^\d+$/.test(priority ?? "") ? Number(priority) : null,
      state,
      deadTime: deadTime && /^\d+(?:\.\d+)?$/.test(deadTime) ? Number(deadTime) : null,
      interface: interfaceName,
      address,
    });
  }
  return neighbors;
}

function parseOspfRouteCount(raw: string): number | null {
  const match = raw.match(/^(\d+)\s+of\s+\d+\s+routes\s+for\s+\d+\s+networks?/im);
  return match?.[1] ? Number(match[1]) : null;
}

function parseOspfCommandStatuses(raw: string): Record<string, number> {
  return Object.fromEntries(
    [...raw.matchAll(/^(neighbors|v2count|v3count|v2routes|v3routes|interfaces)=(-?\d+)$/gm)]
      .map((match) => [match[1]!, Number(match[2])]),
  );
}

const OSPF_STATUS_KEYS = ["neighbors", "v2count", "v2routes", "v3count", "v3routes", "interfaces"] as const;

function ospfStatusMarkerError(raw: string, statuses: Record<string, number>): string | null {
  // Agents predating the status marker emitted no marker at all. Keep that
  // output useful while rejecting a marker that is present but incomplete or
  // malformed, which would otherwise be mistaken for a successful legacy
  // response.
  if (!raw.trim()) return null;
  if (OSPF_STATUS_KEYS.some((key) => statuses[key] === undefined)) return "节点 OSPF 运行态状态标记不完整";
  const unexpected = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .some((line) => !/^(neighbors|v2count|v2routes|v3count|v3routes|interfaces)=-?\d+$/.test(line));
  return unexpected ? "节点 OSPF 运行态状态标记无效" : null;
}

function ospfConfigured(
  status: number | undefined,
  neighborsRaw: string,
  protocolName: string,
  countRaw: string,
  routesRaw: string,
  family: "ipv4" | "ipv6",
): boolean {
  if (status !== undefined) return status === 0;
  // Older Agents did not emit command status markers. Infer configuration
  // from the protocol section or the count/detail response so those Agents
  // remain useful while a newer status-aware Agent is rolled out.
  return neighborsRaw.split(/\r?\n/).some((line) => line.trim() === `${protocolName}:`)
    || parseOspfRouteCount(countRaw) !== null
    || parseRouteDetails(routesRaw, family).routes.length > 0;
}

function ospfVersionRuntime(
  statuses: Record<string, number>, key: "v2" | "v3", protocolName: string,
  neighbors: string, count: string, routes: string,
): OspfRuntimeResult["v2"] {
  const family = key === "v2" ? "ipv4" : "ipv6";
  const countStatus = statuses[`${key}count`];
  const routeStatus = statuses[`${key}routes`];
  const missing = /\bCF_SYM_UNDEFINED\b/.test(count);
  const failedStatus = countStatus !== undefined && countStatus !== 0 ? countStatus
    : routeStatus !== undefined && routeStatus !== 0 ? routeStatus : null;
  return {
    ...parseOspfSectionByTable(neighbors, protocolName),
    routes: missing || failedStatus !== null ? null : parseOspfRouteCount(count) ?? parseRouteDetails(routes, family).routes.length,
    configured: !missing && ospfConfigured(countStatus, neighbors, protocolName, count, routes, family),
    error: !missing && failedStatus !== null ? `OSPF${key} 查询失败（状态码 ${failedStatus}）` : null,
  };
}

async function inspectOspfProtocolRuntime(node: ManagedNode, name: string, timeoutMs: number, signal?: AbortSignal): Promise<OspfProtocolRuntime> {
  try {
    const result = node.transport === "agent"
      ? await executeNodeRpc(node, "bird.protocol", { socketPath: node.socketPath, protocolName: name, ospfState: true }, timeoutMs, signal)
      : await executeNodeCommand(node, [
        `details=$(birdc -s '${node.socketPath}' -v 'show protocols all "${name}"' 2>&1); details_status=$?`,
        `areas=$(birdc -s '${node.socketPath}' 'show ospf ${name}' 2>&1); areas_status=$?`,
        `printf '%s\\n---BIRDBOX-OSPF-STATE---\\nstatus=%s\\n%s\\n' "$details" "$areas_status" "$areas"`,
        `exit "$details_status"`,
      ].join("\n"), { timeout: timeoutMs, maxBuffer: 512 * 1024, signal });
    const [raw = "", state] = result.stdout.split("---BIRDBOX-OSPF-STATE---");
    if (!result.ok && !/no protocols? match(?:es)?|no such protocol/i.test(`${result.stderr} ${raw}`)) throw new Error(result.stderr || raw || "协议检查失败");
    const match = state?.match(/^\s*status=(\d+)\r?\n([\s\S]*)$/);
    return parseOspfProtocolRuntime(raw, name, match ? { ok: match[1] === "0", output: match[2] ?? "" } : state === undefined ? undefined : { ok: false, output: "节点 OSPF Area 状态标记不完整" });
  } catch (error) { return { state: "error", areas: [], raw: "", error: error instanceof Error ? error.message : "协议检查失败" }; }
}

export async function inspectOspfRuntime(
  nodeInput: unknown,
  protocolNames: { v2: string; v3: string },
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<OspfRuntimeResult> {
  const node = normalizeNode(nodeInput);
  const v2 = normalizeId(protocolNames.v2, "OSPFv2 协议名称");
  const v3 = normalizeId(protocolNames.v3, "OSPFv3 协议名称");
  const boundedTimeout = Math.max(250, Math.min(timeoutMs, 120_000));
  const detailsTimeout = Math.min(boundedTimeout, 10_000);
  const [protocol2, protocol3, result] = await Promise.all([
    inspectOspfProtocolRuntime(node, v2, detailsTimeout, signal),
    inspectOspfProtocolRuntime(node, v3, detailsTimeout, signal),
    node.transport === "agent"
      ? executeNodeRpc(node, "bird.ospf", { socketPath: node.socketPath, v2, v3 }, boundedTimeout, signal)
      : executeNodeCommand(node, ospfCommand(node, v2, v3), { timeout: Math.min(boundedTimeout, 15_000), signal }),
  ]);
  const [payload = "", statusRaw = ""] = result.stdout.split("---BIRDBOX-OSPF-STATUS---");
  const [neighbors = "", v2count = "", v2routes = "", v3count = "", v3routes = "", interfaces = ""] = payload.split(/---BIRDBOX-OSPF-(?:V2-COUNT|V2-ROUTES|V3-COUNT|V3-ROUTES|INTERFACES)---/);
  const statuses = parseOspfCommandStatuses(statusRaw);
  const statusError = ospfStatusMarkerError(statusRaw, statuses);
  const routes4 = parseRouteDetails(v2routes, "ipv4");
  const routes6 = parseRouteDetails(v3routes, "ipv6");
  const reachable = !statusError && result.ok && !statuses.neighbors && !statuses.interfaces;
  return {
    reachable,
    error: reachable ? null : statusError || result.stderr || "节点不可达",
    v2: { ...ospfVersionRuntime(statuses, "v2", v2, neighbors, v2count, v2routes), protocol: protocol2 },
    v3: { ...ospfVersionRuntime(statuses, "v3", v3, neighbors, v3count, v3routes), protocol: protocol3 },
    neighbors: [
      ...parseOspfNeighborDetails(neighbors, v2, "ospfv2"),
      ...parseOspfNeighborDetails(neighbors, v3, "ospfv3"),
    ],
    routes: [
      ...routes4.routes.map((route) => ({ ...route, version: "ospfv2" as const })),
      ...routes6.routes.map((route) => ({ ...route, version: "ospfv3" as const })),
    ],
    routesTruncated: routes4.truncated || routes6.truncated,
    interfaces: interfaces.split(/\r?\n/).map((item) => item.trim()).filter((item) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(item)),
  };
}

function ospfCommand(node: ManagedNode, v2: string, v3: string): string {
  return [
    `neighbors=$(birdc -s '${node.socketPath}' 'show ospf neighbors' 2>&1) || neighbors_status=$?; neighbors_status=\${neighbors_status:-0}`,
    `v2count=$(birdc -s '${node.socketPath}' 'show route protocol ${v2} count' 2>&1) || v2count_status=$?; v2count_status=\${v2count_status:-0}`,
    `v3count=$(birdc -s '${node.socketPath}' 'show route protocol ${v3} count' 2>&1) || v3count_status=$?; v3count_status=\${v3count_status:-0}`,
    // Capture birdc's status before formatting the bounded route preview so
    // awk/paste cannot mask a failed BIRD query.
    `v2routes_raw=$(birdc -s '${node.socketPath}' 'show route table master4 protocol ${v2} all' 2>&1); v2routes_status=$?; v2routes=$(printf '%s\\n' "$v2routes_raw" | awk 'BEGIN { count = 0 } /^[[:space:]]*[0-9A-Fa-f:.]+\\/[0-9]+[[:space:]]/ { count += 1; if (count == 201) print "---BIRDBOX-ROUTE-TRUNCATED---" } count <= 200 { print }')`,
    `v3routes_raw=$(birdc -s '${node.socketPath}' 'show route table master6 protocol ${v3} all' 2>&1); v3routes_status=$?; v3routes=$(printf '%s\\n' "$v3routes_raw" | awk 'BEGIN { count = 0 } /^[[:space:]]*[0-9A-Fa-f:.]+\\/[0-9]+[[:space:]]/ { count += 1; if (count == 201) print "---BIRDBOX-ROUTE-TRUNCATED---" } count <= 200 { print }')`,
    "interfaces_raw=\$(ip -o link show 2>/dev/null) || interfaces_status=\$?; interfaces=\$(printf '%s\\n' \"\$interfaces_raw\" | sed -n 's/^[0-9]*: \\([^:@]*\\).*$/\\1/p' | paste -sd '\\n' -); interfaces_status=\${interfaces_status:-0}",
    "printf '%s\\n---BIRDBOX-OSPF-V2-COUNT---\\n%s\\n---BIRDBOX-OSPF-V2-ROUTES---\\n%s\\n---BIRDBOX-OSPF-V3-COUNT---\\n%s\\n---BIRDBOX-OSPF-V3-ROUTES---\\n%s\\n---BIRDBOX-OSPF-INTERFACES---\\n%s\\n---BIRDBOX-OSPF-STATUS---\\nneighbors=%s\\nv2count=%s\\nv2routes=%s\\nv3count=%s\\nv3routes=%s\\ninterfaces=%s\\n' \"$neighbors\" \"$v2count\" \"$v2routes\" \"$v3count\" \"$v3routes\" \"$interfaces\" \"$neighbors_status\" \"$v2count_status\" \"$v2routes_status\" \"$v3count_status\" \"$v3routes_status\" \"$interfaces_status\"",
  ].join("\n");
}

function deploymentNode(input: unknown): ManagedNode {
  const node = normalizeNode(input);
  if (node.deploymentMode === "include") validateManagedPaths(node);
  return node;
}

export async function checkIncludeNodeAccess(nodeInput: unknown, signal?: AbortSignal): Promise<NodeCommandResult> {
  const node = deploymentNode(nodeInput);
  assertValidation(node.deploymentMode === "include", "只有 Include 节点需要执行接入检查");
  if (node.transport === "agent") {
    return executeNodeRpc(node, "bird.access", {
      mainConfigPath: node.mainConfigPath,
      generatedConfigPath: node.generatedConfigPath,
      socketPath: node.socketPath,
    }, 20_000, signal);
  }
  const directory = path.posix.dirname(node.generatedConfigPath);
  const command = [
    "set -eu",
    `test -S '${node.socketPath}' || { echo 'BIRD 控制 Socket 不存在：${node.socketPath}' >&2; exit 1; }`,
    `test -r '${node.mainConfigPath}' || { echo 'SSH 用户无法读取 BIRD 主配置：${node.mainConfigPath}' >&2; exit 1; }`,
    `test -d '${directory}' || { echo 'Birdbox 配置目录不存在：${directory}' >&2; exit 1; }`,
    `test -w '${directory}' || { echo 'SSH 用户无法写入 Birdbox 配置目录：${directory}' >&2; exit 1; }`,
    // generated.conf is controller-owned output, but older installations may
    // have it as a regular file after manual edits; read access is sufficient
    // because stage/apply will replace it atomically with the new candidate.
    `[ ! -e '${node.generatedConfigPath}' ] || test -r '${node.generatedConfigPath}' || { echo 'SSH 用户无法读取 Birdbox 生成配置：${node.generatedConfigPath}' >&2; exit 1; }`,
    ...includeChecks(node),
    `birdc -s '${node.socketPath}' 'show status' || { echo 'SSH 用户无法访问 BIRD 控制 Socket：${node.socketPath}' >&2; exit 1; }`,
    "printf '\n---BIRDBOX-ACCESS---\n'",
    "id -un",
    "id -Gn",
  ].join("\n");
  return executeNodeCommand(node, command, { timeout: 12_000, signal });
}

export async function inspectProtocolRoutes(
  nodeInput: unknown,
  protocolNameInput: unknown,
  family: AddressFamily,
  direction: "import" | "export",
  options: RouteInspectionOptions = {},
): Promise<RouteInspectionResult> {
  const node = normalizeNode(nodeInput);
  const protocolName = normalizeId(protocolNameInput, "BGP 协议名称");
  assertValidation(family === "ipv4" || family === "ipv6", "路由地址族不合法");
  assertValidation(direction === "import" || direction === "export", "路由方向不合法");
  const limit = options.limit ?? 200;
  assertValidation(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, "路由明细数量限制不合法");
  const offset = options.offset ?? 0;
  assertValidation(Number.isSafeInteger(offset) && offset >= 0 && offset <= 1_000_000, "路由明细偏移量不合法");
  const table = normalizeOptionalName(options.table, "Channel 路由表名称") ?? (family === "ipv4" ? "master4" : "master6");
  const target = options.target?.trim() ?? "";
  assertValidation(!target || net.isIP(target) === (family === "ipv4" ? 4 : 6), "查询目标必须与协议地址族一致");
  if (node.transport === "agent") {
    const result = await executeNodeRpc(node, "bird.routes", {
      socketPath: node.socketPath,
      table,
      protocolName: options.tableOnly ? undefined : protocolName,
      direction: options.tableOnly ? undefined : direction,
      ...(target ? { target } : {}),
      limit,
      offset,
    }, 25_000, options.signal);
    return {
      ok: result.ok,
      ...parseRouteDetails(result.stdout, family, limit, offset),
      offset,
      error: result.ok ? null : (result.stderr || result.stdout || "无法读取 BIRD 路由明细"),
    };
  }
  const routeSelector = options.tableOnly ? (target ? `for ${target}` : "") : direction === "import" ? `${target ? `for ${target} ` : ""}protocol ${protocolName}` : `${target ? `for ${target} ` : ""}export ${protocolName}`;
  const query = `show route table ${table} ${routeSelector} all`;
  const command = `
status_file=$(mktemp)
filter_status_file=$(mktemp)
cleanup_route_query() { rm -f "$status_file" "$filter_status_file"; }
trap cleanup_route_query EXIT HUP INT TERM
output=$(
  (birdc -s '${node.socketPath}' '${query}' 2>&1; printf '%s' "$?" > "$status_file") |
  (
    awk -v offset='${offset}' -v limit='${limit}' '
      BEGIN { if (offset > 0) print "---BIRDBOX-ROUTE-PAGED---" }
      /^[[:space:]]*[[:xdigit:].:]+\\/[0-9]+[[:space:]]/ {
        route_count += 1
        if (route_count > offset + limit) {
          print "---BIRDBOX-ROUTE-TRUNCATED---"
          exit
        }
        selected = route_count > offset
        if (selected) print
        next
      }
      { if (route_count == 0 || (route_count > offset && route_count <= offset + limit)) print }
    '
    printf '%s' "$?" > "$filter_status_file"
  )
)
status=$(cat "$status_file" 2>/dev/null || printf '1')
filter_status=$(cat "$filter_status_file" 2>/dev/null || printf '1')
cleanup_route_query
trap - EXIT HUP INT TERM
printf '%s\n' "$output"
if [ "$filter_status" -ne 0 ]; then
  exit "$filter_status"
fi
if [ "$status" -ne 0 ] && ! printf '%s\n' "$output" | grep -q '^---BIRDBOX-ROUTE-TRUNCATED---$'; then
  exit "$status"
fi
`.trim();
  const result = await executeNodeCommand(node, command, { timeout: 20_000, maxBuffer: 2 * 1024 * 1024, signal: options.signal });
  return {
    ok: result.ok,
    ...parseRouteDetails(result.stdout, family, limit, offset),
    offset,
    error: result.ok ? null : (result.stderr || result.stdout || "无法读取 BIRD 路由明细"),
  };
}

export async function inspectRoutePath(nodeInput: unknown, targetInput: unknown, signal?: AbortSignal): Promise<RoutePathResult> {
  const node = normalizeNode(nodeInput);
  const target = normalizeIPAddress(targetInput, "目标 IP 地址");
  const baseTarget = target.includes("%") ? target.slice(0, target.lastIndexOf("%")) : target;
  assertValidation(net.isIP(baseTarget) !== 0, "目标 IP 地址不合法");
  const family: AddressFamily = net.isIP(baseTarget) === 4 ? "ipv4" : "ipv6";
  const table = family === "ipv4" ? "master4" : "master6";
  const result = node.transport === "agent"
    ? await executeNodeRpc(node, "bird.routes", { socketPath: node.socketPath, table, target }, 20_000, signal)
    : await executeNodeCommand(
      node,
      `birdc -s '${node.socketPath}' 'show route table ${table} for ${target} all' 2>&1`,
      { timeout: 15_000, maxBuffer: 512 * 1024, signal },
    );
  const parsed = parseRoutePath(result.stdout, family, 16);
  return {
    reachable: result.ok && parsed.routes.length > 0,
    error: result.ok ? (parsed.routes.length ? null : "路由表中没有到达该目标 IP 的路径") : (result.stderr || result.stdout || "无法读取 BIRD 路由"),
    target,
    family,
    table,
    routes: parsed.routes,
    truncated: parsed.truncated,
    limit: parsed.limit,
  };
}

/** Stage a content-addressed version without touching the active path. */
function stageVersion(active: string, name: string, resource: boolean): string[] {
  const versions = path.posix.join(path.posix.dirname(active), "versions");
  const prefix = resource ? path.posix.basename(active, ".conf") : path.posix.basename(active);
  return [
    `mkdir -p '${versions}'`,
    `chgrp "$bird_group" '${versions}'`,
    `chmod 0750 '${versions}'`,
    pruneStagedVersions(active, `${versions}/${prefix}`),
    `tmp=$(mktemp '${versions}/${name}.XXXXXX')`,
    `trap 'rm -f "$tmp"' 0`,
    "trap 'exit 1' 1 2 15",
    'cat > "$tmp"',
    'chgrp "$bird_group" "$tmp"',
    'chmod 0640 "$tmp"',
    `mv -f "$tmp" '${versions}/${name}'`,
    `ln -sfn 'versions/${name}' '${active}.candidate'`,
    "trap - 0 1 2 15",
  ];
}

async function stageResourceFiles(node: ManagedNode, bundle: NodeConfigBundle, directory: string, signal?: AbortSignal): Promise<NodeCommandResult> {
  const resources = path.posix.join(directory, "resources");
  for (const resource of bundle.resources) {
    const active = path.posix.join(resources, resource.relativePath);
    const name = versionName(resource.relativePath, resource.content, true);
    const result = await executeNodeCommand(node, [
      "set -eu", "umask 0077",
      REMOTE_FILE_GID_HELPER,
      `if [ "$(id -u)" -eq 0 ]; then if [ -S '${node.socketPath}' ]; then bird_group=$(file_gid '${node.socketPath}'); else bird_group=$(id -g bird); fi; else bird_group=$(id -g); fi`,
      `mkdir -p '${resources}'`,
      `chgrp "$bird_group" '${resources}'`,
      `chmod 0750 '${resources}'`,
      ...stageVersion(active, name, true),
    ].join("\n"), { timeout: 15_000, input: resource.content, signal });
    if (!result.ok) return result;
  }
  return { ok: true, stdout: "", stderr: "" };
}

/** Validate a temporary include graph. The live resources are never switched during a check. */
function checkStagedFiles(node: ManagedNode, active: string, bundle: NodeConfigBundle): string[] {
  const include = node.deploymentMode === "include";
  const directory = path.posix.dirname(active);
  const paths = bundle.resources.map(file => configResourcePath(node, file.relativePath));
  if (!include && !paths.length) return [`bird -p -c '${active}.candidate'`];
  return [
    `check_dir=$(mktemp -d '${directory}/.birdbox-check.XXXXXX')`,
    `trap 'rm -rf "$check_dir"' 0`,
    "trap 'exit 1' 1 2 15",
    ...(paths.length ? [
      `awk -v targets='${paths.join(" ")}' '${ACTIVE_BIRD_INCLUDE_AWK}' '${active}.candidate' > "$check_dir/generated.conf" || { echo '候选配置缺少活动资源 Include' >&2; exit 1; }`,
    ] : [`cp '${active}.candidate' "$check_dir/generated.conf"`]),
    ...(include ? [
      `awk -v target='${active}' -v replacement="$check_dir/generated.conf" '${ACTIVE_BIRD_INCLUDE_AWK}' '${node.mainConfigPath}' > "$check_dir/main.conf" || { echo 'BIRD 主配置缺少活动 Include：${active}' >&2; exit 1; }`,
      `cd '${path.posix.dirname(node.mainConfigPath)}' && bird -p -c "$check_dir/main.conf"`,
    ] : ['bird -p -c "$check_dir/generated.conf"']),
  ];
}

interface DeploymentTaskOptions {
  signal?: AbortSignal;
  deploymentId?: string;
}

function executeBirdConfigTask(
  node: ManagedNode,
  method: "bird.stage" | "bird.apply" | "bird.rollback",
  bundle: NodeConfigBundle,
  options: DeploymentTaskOptions,
): Promise<NodeCommandResult> {
  return executeNodeRpc(node, method, {
    deploymentMode: node.deploymentMode,
    mainConfigPath: node.mainConfigPath,
    generatedConfigPath: node.generatedConfigPath,
    socketPath: node.socketPath,
    baseDirectory: node.deploymentMode === "include" ? path.posix.dirname(node.generatedConfigPath) : RUNTIME.baseDir,
    config: bundle.main,
    resources: bundle.resources,
    removedResources: bundle.removedResources ?? [],
    ...(options.deploymentId && { deploymentId: options.deploymentId }),
  }, 60_000, options.signal);
}

function deviceCheck(node: ManagedNode, signal?: AbortSignal) {
  return executeNodeCommand(node, [
    "set -eu",
    `test -r '${node.mainConfigPath}'`,
    activeDeviceCheckCommand(node.mainConfigPath),
    `[ ! -e '${node.generatedConfigPath}' ] || test -r '${node.generatedConfigPath}'`,
  ].join("\n"), { timeout: 12_000, signal });
}

export async function stageAndValidate(nodeInput: unknown, bundleInput: string | NodeConfigBundle, options: DeploymentTaskOptions = {}): Promise<NodeCommandResult> {
  const node = deploymentNode(nodeInput);
  const bundle = configBundle(bundleInput);
  if (node.transport === "agent") return executeBirdConfigTask(node, "bird.stage", bundle, options);
  const include = node.deploymentMode === "include";
  const active = activeConfigPath(node);
  const directory = path.posix.dirname(active);
  if (include) {
    const check = await deviceCheck(node, options.signal);
    if (!check.ok) return check;
  }
  const staged = await stageResourceFiles(node, bundle, directory, options.signal);
  if (!staged.ok) return staged;
  const command = [
    "set -eu", "umask 0077",
    ...(include ? [
      `test -S '${node.socketPath}'`,
      `test -w '${directory}'`,
      REMOTE_FILE_GID_HELPER,
      `bird_group=$(file_gid '${node.socketPath}')`,
      'test -n "$bird_group" && test "$bird_group" != 0 || exit 1',
      ...stageVersion(active, versionName(path.posix.basename(active), bundle.main), false),
    ] : [
      `if [ "$(id -u)" -eq 0 ]; then install -d -o bird -g bird -m 0750 '${directory}'; else mkdir -p '${directory}' && chmod 0750 '${directory}'; fi`,
      `tmp=$(mktemp '${active}.XXXXXX')`,
      `trap 'rm -f "$tmp"' 0`,
      "trap 'exit 1' 1 2 15",
      'cat > "$tmp"',
      'if [ "$(id -u)" -eq 0 ]; then chown bird:bird "$tmp"; fi',
      'chmod 0640 "$tmp"',
      `mv -f "$tmp" '${active}.candidate'`,
      "trap - 0 1 2 15",
    ]),
    ...checkStagedFiles(node, active, bundle),
    ...(options.deploymentId ? [markDeploymentStaged(active, options.deploymentId)] : []),
  ].join("\n");
  const result = await executeNodeCommand(node, command, { timeout: 15_000, input: bundle.main, signal: options.signal });
  return result.ok && options.deploymentId ? { ...result, rollbackPrepared: true } : result;
}

export async function applyStagedConfig(nodeInput: unknown, bundleInput: string | NodeConfigBundle = "", options: DeploymentTaskOptions = {}): Promise<NodeCommandResult> {
  const node = deploymentNode(nodeInput);
  const bundle = configBundle(bundleInput);
  if (node.transport === "agent") return executeBirdConfigTask(node, "bird.apply", bundle, options);
  const command = birdFileTransaction(node, bundle, "apply", options.deploymentId);
  const result = await executeNodeCommand(node, command, { timeout: 20_000 });
  if (!result.ok && result.stderr.split("\n").at(-1) === APPLY_NOT_STARTED) {
    return { ...result, code: "APPLY_NOT_STARTED", stderr: result.stderr.slice(0, -APPLY_NOT_STARTED.length).trim() };
  }
  return result;
}

export async function rollbackNode(nodeInput: unknown, bundleInput: string | NodeConfigBundle = "", options: DeploymentTaskOptions = {}): Promise<NodeCommandResult> {
  const node = deploymentNode(nodeInput);
  const bundle = configBundle(bundleInput);
  if (node.transport === "agent") return executeBirdConfigTask(node, "bird.rollback", bundle, options);
  const command = birdFileTransaction(node, bundle, "rollback", options.deploymentId);
  return executeNodeCommand(node, command, { timeout: 20_000 });
}

export async function setProtocolState(nodeInput: unknown, protocolNameInput: unknown, enabled: boolean): Promise<NodeCommandResult> {
  const node = normalizeNode(nodeInput);
  const protocolName = normalizeId(protocolNameInput, "BGP 协议名称");
  assertValidation(typeof enabled === "boolean", "BGP 协议状态不合法");
  if (node.transport === "agent") {
    return executeNodeRpc(node, "bird.protocol_state", {
      socketPath: node.socketPath,
      protocolName,
      enabled,
    }, 15_000);
  }
  const command = `${enabled ? "enable" : "disable"} ${protocolName}`;
  return executeNodeCommand(node, `birdc -s '${node.socketPath}' '${command}'`, { timeout: 10_000 });
}

export async function stopProtocol(nodeInput: unknown, protocolName: unknown): Promise<NodeCommandResult> {
  return setProtocolState(nodeInput, protocolName, false);
}

export async function startProtocol(nodeInput: unknown, protocolName: unknown): Promise<NodeCommandResult> {
  return setProtocolState(nodeInput, protocolName, true);
}

export async function loadSeedNodes(nodesPath: string): Promise<ManagedNode[]> {
  const content = await fs.readFile(nodesPath, "utf8");
  const input = JSON.parse(content) as unknown;
  assertValidation(Array.isArray(input), "受管节点配置必须是数组");
  return input.map(normalizeNode);
}

export async function saveJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, filePath);
}
