import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";

import type { AddressFamily, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { NodeRuntime, RouteDetail, OspfProtocolRuntime } from "../packages/contracts/src/api.js";
import { parseOspfProtocolRuntime } from "./ospf-runtime-details.js";
import {
  RUNTIME,
  assertValidation,
  normalizeId,
  normalizeIPAddress,
  normalizeNode,
  normalizeOptionalName,
} from "./bird-normalize-common.js";
import { extractProtocolDetails, parseProtocolStatuses, parseRouteDetails, parseRoutePath, type RoutePathEntry } from "./bird-runtime-parser.js";
import { configBundle, type NodeConfigBundle } from "./config-bundle.js";
import {
  configureManagedSsh,
  executeNodeRpc,
  executeNodeCommand,
  type NodeCommandResult,
  type NodeExecutorOptions,
} from "./node-executor.js";

export { configureManagedSsh, executeNodeCommand, executeNodeRpc } from "./node-executor.js";
export { configureAgentBroker } from "./node-executor.js";
export type { NodeCommandResult, NodeExecutorOptions } from "./node-executor.js";

interface RouteInspectionOptions {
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

export interface OspfRuntimeResult {
  reachable: boolean;
  error: string | null;
  v2: { state: string | null; neighbors: number; routes: number | null; configured?: boolean; error?: string | null; protocol?: OspfProtocolRuntime };
  v3: { state: string | null; neighbors: number; routes: number | null; configured?: boolean; error?: string | null; protocol?: OspfProtocolRuntime };
  neighbors: OspfNeighborRuntime[];
  routes: OspfRouteRuntime[];
  routesTruncated: boolean;
  interfaces: string[];
}

export interface OspfNeighborRuntime {
  version: "ospfv2" | "ospfv3";
  routerId: string;
  priority: number | null;
  state: string;
  deadTime: number | null;
  interface: string;
  address: string;
}

export interface OspfRouteRuntime extends RouteDetail {
  version: "ospfv2" | "ospfv3";
}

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

export const ACTIVE_BIRD_INCLUDE_AWK = `
BEGIN {
  quote = sprintf("%c", 34)
  backslash = sprintf("%c", 92)
}
function strip_comments(source, output, cursor, character, pair, quoted, escaped, ending) {
  output = ""
  for (cursor = 1; cursor <= length(source);) {
    character = substr(source, cursor, 1)
    pair = substr(source, cursor, 2)
    if (in_block_comment) {
      ending = index(substr(source, cursor), "*/")
      if (!ending) return output
      cursor += ending + 1
      in_block_comment = 0
      continue
    }
    if (quoted) {
      output = output character
      if (escaped) escaped = 0
      else if (character == backslash) escaped = 1
      else if (character == quote) quoted = 0
      cursor += 1
      continue
    }
    if (character == quote) {
      quoted = 1
      output = output character
      cursor += 1
      continue
    }
    if (pair == "/*") {
      in_block_comment = 1
      cursor += 2
      continue
    }
    if (pair == "//" || character == "#") break
    output = output character
    cursor += 1
  }
  return output
}
{
  line = strip_comments($0)
  sub(/^[[:space:]]*/, "", line)
  sub(/[[:space:]]*$/, "", line)
  if (line ~ /^include[[:space:]]+"/) {
    rest = line
    sub(/^include[[:space:]]+"/, "", rest)
    ending = index(rest, quote)
    suffix = substr(rest, ending + 1)
    sub(/^[[:space:]]*/, "", suffix)
    sub(/[[:space:]]*$/, "", suffix)
    if (ending && substr(rest, 1, ending - 1) == target && suffix == ";") found = 1
  }
}
END { exit found ? 0 : 1 }
`.trim();

// Include deployments rely on the host's interface discovery protocol. Keep
// this check comment-aware so a commented example cannot satisfy onboarding.
export const ACTIVE_BIRD_DEVICE_AWK = `
BEGIN {
  quote = sprintf("%c", 34)
  backslash = sprintf("%c", 92)
}
function strip_comments(source, output, cursor, character, pair, quoted, escaped, ending) {
  output = ""
  for (cursor = 1; cursor <= length(source);) {
    character = substr(source, cursor, 1)
    pair = substr(source, cursor, 2)
    if (in_block_comment) {
      ending = index(substr(source, cursor), "*/")
      if (!ending) return output
      cursor += ending + 1
      in_block_comment = 0
      continue
    }
    if (quoted) {
      output = output character
      if (escaped) escaped = 0
      else if (character == backslash) escaped = 1
      else if (character == quote) quoted = 0
      cursor += 1
      continue
    }
    if (character == quote) {
      quoted = 1
      output = output character
      cursor += 1
      continue
    }
    if (pair == "/*") {
      in_block_comment = 1
      cursor += 2
      continue
    }
    if (pair == "//" || character == "#") break
    output = output character
    cursor += 1
  }
  return output
}
{
  line = strip_comments($0)
  sub(/^[[:space:]]*/, "", line)
  if (line ~ /^protocol[[:space:]]+device([[:space:]]|$)/) found = 1
}
END { exit found ? 0 : 1 }
`.trim();

const ACTIVE_BIRD_DEVICE_ERROR = "BIRD 主配置缺少活动 protocol device 协议。OSPF/接口发现需要 protocol device，请在主配置中添加 protocol device { }; 后重新预检。";

function activeDeviceCheckCommand(mainConfigPath: string): string {
  return `awk '${ACTIVE_BIRD_DEVICE_AWK}' '${mainConfigPath}' || { echo '${ACTIVE_BIRD_DEVICE_ERROR}' >&2; exit 1; }`;
}

export const runOnNode = executeNodeCommand;

export async function inspectNode(nodeInput: unknown, timeoutMs = 20_000): Promise<NodeRuntime> {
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
    ? await executeNodeRpc(node, "bird.inspect", { socketPath: node.socketPath }, boundedTimeout)
    : await executeNodeCommand(node, command, { timeout: Math.min(boundedTimeout, 12_000) });
  const [payload = "", statusRaw = ""] = result.stdout.split("---BIRDBOX-STATUS---");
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
export async function inspectProtocolDetails(nodeInput: unknown, protocolNameInput: unknown, timeoutMs = 20_000): Promise<ProtocolDetailsResult> {
  const node = normalizeNode(nodeInput);
  const protocolName = normalizeId(protocolNameInput, "BGP 协议名称");
  if (node.transport === "agent") {
    const result = await executeNodeRpc(node, "bird.protocol", {
      socketPath: node.socketPath,
      protocolName,
    }, timeoutMs);
    return {
      ok: result.ok,
      output: extractProtocolDetails(result.stdout, protocolName),
      error: result.ok ? null : (result.stderr || result.stdout || "无法读取 BIRD 协议详情"),
    };
  }
  const result = await executeNodeCommand(
    node,
    `birdc -s '${node.socketPath}' -v 'show protocols all "${protocolName}"' 2>&1`,
    { timeout: Math.min(timeoutMs, 15_000), maxBuffer: 512 * 1024 },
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

function parseOspfSection(raw: string, protocolName: string): { state: string | null; neighbors: number } {
  const escaped = protocolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const section = raw.match(new RegExp(`(?:^|\\n)${escaped}:\\s*\\n([\\s\\S]*?)(?=\\n[^\\s].*:\\s*$|$)`, "m"))?.[1] ?? "";
  const states = [...section.matchAll(/^\s*\S+\s+\d+\s+([^\s]+(?:\/[^\s]+)?)/gm)].map((match) => match[1] ?? "");
  const full = states.filter((value) => value.toLowerCase().startsWith("full")).length;
  return { state: states[0] ?? null, neighbors: full || states.length };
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

async function inspectOspfProtocolRuntime(node: ManagedNode, name: string, timeoutMs: number): Promise<OspfProtocolRuntime> {
  try {
    const result = node.transport === "agent"
      ? await executeNodeRpc(node, "bird.protocol", { socketPath: node.socketPath, protocolName: name, ospfState: true }, timeoutMs)
      : await executeNodeCommand(node, [
        `details=$(birdc -s '${node.socketPath}' -v 'show protocols all "${name}"' 2>&1); details_status=$?`,
        `areas=$(birdc -s '${node.socketPath}' 'show ospf ${name}' 2>&1); areas_status=$?`,
        `printf '%s\\n---BIRDBOX-OSPF-STATE---\\nstatus=%s\\n%s\\n' "$details" "$areas_status" "$areas"`,
        `exit "$details_status"`,
      ].join("\n"), { timeout: timeoutMs, maxBuffer: 512 * 1024 });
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
): Promise<OspfRuntimeResult> {
  const node = normalizeNode(nodeInput);
  const v2 = normalizeId(protocolNames.v2, "OSPFv2 协议名称");
  const v3 = normalizeId(protocolNames.v3, "OSPFv3 协议名称");
  const boundedTimeout = Math.max(250, Math.min(timeoutMs, 120_000));
  const protocolDetails = Promise.all([v2, v3].map(name => inspectOspfProtocolRuntime(node, name, Math.min(boundedTimeout, 10_000))));
  if (node.transport === "agent") {
    const result = await executeNodeRpc(node, "bird.ospf", {
      socketPath: node.socketPath,
      v2,
      v3,
    }, boundedTimeout);
    const [payload = "", statusRaw = ""] = result.stdout.split("---BIRDBOX-OSPF-STATUS---");
    const [neighbors = "", v2count = "", v2routes = "", v3count = "", v3routes = "", interfaces = ""] = payload.split(/---BIRDBOX-OSPF-(?:V2-COUNT|V2-ROUTES|V3-COUNT|V3-ROUTES|INTERFACES)---/);
    const statuses = parseOspfCommandStatuses(statusRaw);
    const statusError = ospfStatusMarkerError(statusRaw, statuses);
    const [protocol2, protocol3] = await protocolDetails;
    return {
      reachable: !statusError && result.ok && (statuses.neighbors === undefined || statuses.neighbors === 0) && (statuses.interfaces === undefined || statuses.interfaces === 0),
      error: statusError || (result.ok && (statuses.neighbors === undefined || statuses.neighbors === 0) && (statuses.interfaces === undefined || statuses.interfaces === 0) ? null : (result.stderr || "节点不可达")),
      v2: { ...ospfVersionRuntime(statuses, "v2", v2, neighbors, v2count, v2routes), protocol: protocol2 },
      v3: { ...ospfVersionRuntime(statuses, "v3", v3, neighbors, v3count, v3routes), protocol: protocol3 },
      neighbors: [
        ...parseOspfNeighborDetails(neighbors, v2, "ospfv2"),
        ...parseOspfNeighborDetails(neighbors, v3, "ospfv3"),
      ],
      routes: [
        ...parseRouteDetails(v2routes, "ipv4").routes.map((route) => ({ ...route, version: "ospfv2" as const })),
        ...parseRouteDetails(v3routes, "ipv6").routes.map((route) => ({ ...route, version: "ospfv3" as const })),
      ],
      routesTruncated: parseRouteDetails(v2routes, "ipv4").truncated || parseRouteDetails(v3routes, "ipv6").truncated,
      interfaces: interfaces.split(/\r?\n/).map((item) => item.trim()).filter((item) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(item)),
    };
  }
  const command = [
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
  const result = await executeNodeCommand(node, command, { timeout: Math.min(boundedTimeout, 15_000) });
  const [payload = "", statusRaw = ""] = result.stdout.split("---BIRDBOX-OSPF-STATUS---");
  const [neighbors = "", v2count = "", v2routes = "", v3count = "", v3routes = "", interfaces = ""] = payload.split(/---BIRDBOX-OSPF-(?:V2-COUNT|V2-ROUTES|V3-COUNT|V3-ROUTES|INTERFACES)---/);
  const statuses = parseOspfCommandStatuses(statusRaw);
  const statusError = ospfStatusMarkerError(statusRaw, statuses);
  const [protocol2, protocol3] = await protocolDetails;
  return {
    reachable: !statusError && result.ok && (statuses.neighbors === undefined || statuses.neighbors === 0) && (statuses.interfaces === undefined || statuses.interfaces === 0),
    error: statusError || (result.ok && (statuses.neighbors === undefined || statuses.neighbors === 0) && (statuses.interfaces === undefined || statuses.interfaces === 0) ? null : (result.stderr || "节点不可达")),
    v2: { ...ospfVersionRuntime(statuses, "v2", v2, neighbors, v2count, v2routes), protocol: protocol2 },
    v3: { ...ospfVersionRuntime(statuses, "v3", v3, neighbors, v3count, v3routes), protocol: protocol3 },
    neighbors: [
      ...parseOspfNeighborDetails(neighbors, v2, "ospfv2"),
      ...parseOspfNeighborDetails(neighbors, v3, "ospfv3"),
    ],
    routes: [
      ...parseRouteDetails(v2routes, "ipv4").routes.map((route) => ({ ...route, version: "ospfv2" as const })),
      ...parseRouteDetails(v3routes, "ipv6").routes.map((route) => ({ ...route, version: "ospfv3" as const })),
    ],
    routesTruncated: parseRouteDetails(v2routes, "ipv4").truncated || parseRouteDetails(v3routes, "ipv6").truncated,
    interfaces: interfaces.split(/\r?\n/).map((item) => item.trim()).filter((item) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(item)),
  };
}

export async function checkIncludeNodeAccess(nodeInput: unknown): Promise<NodeCommandResult> {
  const node = normalizeNode(nodeInput);
  assertValidation(node.deploymentMode === "include", "只有 Include 节点需要执行接入检查");
  if (node.transport === "agent") {
    return executeNodeRpc(node, "bird.access", {
      mainConfigPath: node.mainConfigPath,
      generatedConfigPath: node.generatedConfigPath,
      socketPath: node.socketPath,
    }, 20_000);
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
    `awk -v target='${node.generatedConfigPath}' '${ACTIVE_BIRD_INCLUDE_AWK}' '${node.mainConfigPath}' || { echo 'BIRD 主配置缺少活动 Include：${node.generatedConfigPath}' >&2; exit 1; }`,
    activeDeviceCheckCommand(node.mainConfigPath),
    `birdc -s '${node.socketPath}' 'show status' || { echo 'SSH 用户无法访问 BIRD 控制 Socket：${node.socketPath}' >&2; exit 1; }`,
    "printf '\n---BIRDBOX-ACCESS---\n'",
    "id -un",
    "id -Gn",
  ].join("\n");
  return executeNodeCommand(node, command, { timeout: 12_000 });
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
    }, 25_000);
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
  const result = await executeNodeCommand(node, command, { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
  return {
    ok: result.ok,
    ...parseRouteDetails(result.stdout, family, limit, offset),
    offset,
    error: result.ok ? null : (result.stderr || result.stdout || "无法读取 BIRD 路由明细"),
  };
}

export async function inspectRoutePath(nodeInput: unknown, targetInput: unknown): Promise<RoutePathResult> {
  const node = normalizeNode(nodeInput);
  const target = normalizeIPAddress(targetInput, "目标 IP 地址");
  const baseTarget = target.includes("%") ? target.slice(0, target.lastIndexOf("%")) : target;
  assertValidation(net.isIP(baseTarget) !== 0, "目标 IP 地址不合法");
  const family: AddressFamily = net.isIP(baseTarget) === 4 ? "ipv4" : "ipv6";
  const table = family === "ipv4" ? "master4" : "master6";
  if (node.transport === "agent") {
    const result = await executeNodeRpc(node, "bird.routes", {
      socketPath: node.socketPath,
      table,
      target,
    }, 20_000);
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
  const result = await executeNodeCommand(
    node,
    `birdc -s '${node.socketPath}' 'show route table ${table} for ${target} all' 2>&1`,
    { timeout: 15_000, maxBuffer: 512 * 1024 },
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

function validateBundle(bundleInput: string | NodeConfigBundle): NodeConfigBundle {
  const bundle = configBundle(bundleInput);
  const seen = new Set<string>();
  for (const resource of bundle.resources) {
    assertValidation(/^define_[A-Za-z_][A-Za-z0-9_]*\.conf$/.test(resource.relativePath), "资源片段路径不合法");
    assertValidation(!seen.has(resource.relativePath), "资源片段路径重复");
    seen.add(resource.relativePath);
  }
  for (const relativePath of bundle.removedResources ?? []) {
    assertValidation(/^define_[A-Za-z_][A-Za-z0-9_]*\.conf$/.test(relativePath), "待删除资源片段路径不合法");
    assertValidation(!seen.has(relativePath), "资源片段不能同时更新和删除");
    seen.add(relativePath);
  }
  return bundle;
}

async function stageResourceFiles(node: ManagedNode, bundle: NodeConfigBundle, baseDirectory: string): Promise<NodeCommandResult> {
  for (const resource of bundle.resources) {
    const activePath = `${baseDirectory}/resources/${resource.relativePath}`;
    const resourceDirectory = `${baseDirectory}/resources`;
    const versionDirectory = `${resourceDirectory}/versions`;
    const hash = createHash("sha256").update(resource.content).digest("hex").slice(0, 16);
    const versionName = `${resource.relativePath.replace(/\.conf$/, "")}.${hash}.conf`;
    const versionPath = `${versionDirectory}/${versionName}`;
    const result = await executeNodeCommand(node, [
      "set -eu", "umask 0077",
      REMOTE_FILE_GID_HELPER,
      `if [ "$(id -u)" -eq 0 ]; then if [ -S '${node.socketPath}' ]; then bird_group=$(file_gid '${node.socketPath}'); else bird_group=$(id -g bird); fi; else bird_group=$(id -g); fi`,
      `mkdir -p '${versionDirectory}'`,
      `chgrp "$bird_group" '${resourceDirectory}' '${versionDirectory}'`,
      `chmod 0750 '${resourceDirectory}' '${versionDirectory}'`,
      `current_file=$(readlink -f '${activePath}' 2>/dev/null || true)`,
      `candidate_file=$(readlink -f '${activePath}.candidate' 2>/dev/null || true)`,
      `for file in '${versionDirectory}/${resource.relativePath.replace(/\.conf$/, "")}.'*.conf '${versionDirectory}/${resource.relativePath.replace(/\.conf$/, "")}.'*.conf.tmp; do [ -e "$file" ] || continue; file_target=$(readlink -f "$file"); if [ "$file_target" != "$current_file" ] && [ "$file_target" != "$candidate_file" ]; then rm -f -- "$file"; fi; done`,
      `cat > '${versionPath}.tmp'`,
      `chgrp "$bird_group" '${versionPath}.tmp'`, `chmod 0640 '${versionPath}.tmp'`,
      `mv -f '${versionPath}.tmp' '${versionPath}'`,
      `ln -sfn 'versions/${versionName}' '${activePath}.candidate'`,
    ].join("\n"), { timeout: 15_000, input: resource.content });
    if (!result.ok) return result;
  }
  return { ok: true, stdout: "", stderr: "" };
}

function resourceSwitchCommands(bundle: NodeConfigBundle, baseDirectory: string, mode: "check" | "apply"): string[] {
  return bundle.resources.flatMap((resource) => {
    const active = `${baseDirectory}/resources/${resource.relativePath}`;
    const candidate = `${active}.candidate`;
    const rollback = `${active}.rollback`;
    const swap = `${active}.switch`;
    if (mode === "check") return [
      `if [ -L '${active}' ]; then old_target=$(readlink '${active}'); else old_target=''; fi`,
      `new_target=$(readlink '${candidate}')`,
      `ln -sfn "$new_target" '${swap}'`, `mv -f '${swap}' '${active}'`,
      `resource_restore_commands="$resource_restore_commands if [ -n '$old_target' ]; then ln -sfn '$old_target' '${swap}'; mv -f '${swap}' '${active}'; else rm -f '${active}'; fi;"`,
    ];
    return [
      `if [ -L '${active}' ]; then old_target=$(readlink '${active}'); ln -sfn "$old_target" '${rollback}'; else rm -f '${rollback}'; fi`,
      `new_target=$(readlink '${candidate}')`, `ln -sfn "$new_target" '${swap}'`, `mv -f '${swap}' '${active}'`,
    ];
  });
}

function resourceRollbackCommands(bundle: NodeConfigBundle, baseDirectory: string): string[] {
  return [...bundle.resources.map((resource) => resource.relativePath), ...(bundle.removedResources ?? [])].flatMap((relativePath) => {
    const active = `${baseDirectory}/resources/${relativePath}`;
    const rollback = `${active}.rollback`;
    const swap = `${active}.switch`;
    return [`if [ -L '${rollback}' ]; then target=$(readlink '${rollback}'); ln -sfn "$target" '${swap}'; mv -f '${swap}' '${active}'; else rm -f '${active}'; fi`];
  });
}

function resourceRemovalCommands(bundle: NodeConfigBundle, baseDirectory: string): string[] {
  return (bundle.removedResources ?? []).flatMap((relativePath) => {
    const active = `${baseDirectory}/resources/${relativePath}`;
    const rollback = `${active}.rollback`;
    return [`if [ -L '${active}' ]; then old_target=$(readlink '${active}'); ln -sfn "$old_target" '${rollback}'; rm -f '${active}'; else rm -f '${rollback}'; fi`];
  });
}

export async function stageAndValidate(nodeInput: unknown, bundleInput: string | NodeConfigBundle, options: { signal?: AbortSignal } = {}): Promise<NodeCommandResult> {
  const node = normalizeNode(nodeInput);
  const bundle = validateBundle(bundleInput);
  if (node.transport === "agent") {
    const baseDirectory = node.deploymentMode === "include" ? path.posix.dirname(node.generatedConfigPath) : RUNTIME.baseDir;
    return executeNodeRpc(node, "bird.stage", {
      deploymentMode: node.deploymentMode,
      mainConfigPath: node.mainConfigPath,
      generatedConfigPath: node.generatedConfigPath,
      socketPath: node.socketPath,
      baseDirectory,
      config: bundle.main,
      resources: bundle.resources,
      removedResources: bundle.removedResources ?? [],
    }, 60_000, options.signal);
  }
  const config = bundle.main;
  if (node.deploymentMode === "include") {
    const activePath = node.generatedConfigPath;
    const directory = path.posix.dirname(activePath);
    const basename = path.posix.basename(activePath);
    const versionName = `${basename}.${createHash("sha256").update(config).digest("hex").slice(0, 16)}.conf`;
    const versionPath = `${directory}/versions/${versionName}`;
    const candidateTarget = `versions/${versionName}`;
    const candidateLink = `${activePath}.candidate`;
    const deviceCheck = await executeNodeCommand(node, [
      "set -eu",
      `test -r '${node.mainConfigPath}'`,
      activeDeviceCheckCommand(node.mainConfigPath),
      `[ ! -e '${node.generatedConfigPath}' ] || test -r '${node.generatedConfigPath}'`,
    ].join("\n"), { timeout: 12_000 });
    if (!deviceCheck.ok) return deviceCheck;
    const stagedResources = await stageResourceFiles(node, bundle, directory);
    if (!stagedResources.ok) return stagedResources;
    const command = [
      "set -eu",
      "umask 0077",
      `test -S '${node.socketPath}'`,
      `test -w '${directory}'`,
      REMOTE_FILE_GID_HELPER,
      `bird_group=$(file_gid '${node.socketPath}')`,
      `test -n "$bird_group" && test "$bird_group" != 0`,
      `mkdir -p '${directory}/versions'`,
      `chgrp "$bird_group" '${directory}/versions'`,
      `chmod 0750 '${directory}/versions'`,
      `current_file=$(readlink -f '${activePath}' 2>/dev/null || true)`,
      `cleanup_staged_versions() { for file in '${directory}/versions/'${basename}.*.conf '${directory}/versions/'${basename}.*.conf.tmp; do [ -e "$file" ] || continue; file_target=$(readlink -f "$file" 2>/dev/null || true); if [ "$file_target" != "$current_file" ]; then rm -f -- "$file"; fi; done; }`,
      "cleanup_staged_versions",
      `cat > '${versionPath}.tmp'`,
      `chgrp "$bird_group" '${versionPath}.tmp'`,
      `chmod 0640 '${versionPath}.tmp'`,
      `mv -f '${versionPath}.tmp' '${versionPath}'`,
      `ln -sfn '${candidateTarget}' '${candidateLink}'`,
      // Preflight must never replace the active generated symlink. Build a
      // temporary main/generated pair instead, then ask BIRD's parser to
      // validate that isolated include graph. This removes the crash window
      // where a killed controller could leave an unvalidated config active.
      `check_dir=$(mktemp -d "${directory}/.birdbox-check.XXXXXX")`,
      `cleanup_check() { rm -rf "$check_dir"; }`,
      "trap cleanup_check EXIT HUP INT TERM",
      `candidate_file=$(readlink -f '${candidateLink}')`,
      `test -n "$candidate_file" && test -r "$candidate_file"`,
      `cp -p "$candidate_file" "$check_dir/generated.conf"`,
      ...bundle.resources.flatMap((resource) => {
        const activeResource = `${directory}/resources/${resource.relativePath}`;
        return [
          `resource_target=$(readlink -f '${activeResource}.candidate')`,
          `test -n "$resource_target" && test -r "$resource_target"`,
          `sed "s|${activeResource}|$resource_target|g" "$check_dir/generated.conf" > "$check_dir/generated.next"`,
          `mv -f "$check_dir/generated.next" "$check_dir/generated.conf"`,
        ];
      }),
      `awk -v target='${activePath}' '${ACTIVE_BIRD_INCLUDE_AWK}' '${node.mainConfigPath}' || { echo 'BIRD 主配置缺少活动 Include：${activePath}' >&2; exit 1; }`,
      `sed "s|${activePath}|$check_dir/generated.conf|g" '${node.mainConfigPath}' > "$check_dir/main.conf"`,
      `cd '${path.posix.dirname(node.mainConfigPath)}' && bird -p -c "$check_dir/main.conf"`,
    ].join("\n");
    return executeNodeCommand(node, command, { timeout: 15_000, input: config });
  }
  const stagedResources = await stageResourceFiles(node, bundle, RUNTIME.baseDir);
  if (!stagedResources.ok) return stagedResources;
  const command = [
    "set -eu",
    "umask 0077",
    // The controller normally runs as root and keeps the runtime tree owned
    // by bird.  Development/test controllers may intentionally run as an
    // unprivileged user; retain the same permissions there without trying
    // to chown a directory the process cannot own.
    `if [ "$(id -u)" -eq 0 ]; then install -d -o bird -g bird -m 0750 '${RUNTIME.baseDir}'; else mkdir -p '${RUNTIME.baseDir}' && chmod 0750 '${RUNTIME.baseDir}'; fi`,
    `cat > '${RUNTIME.configPath}.candidate'`,
    `if [ "$(id -u)" -eq 0 ]; then chown bird:bird '${RUNTIME.configPath}.candidate'; fi`,
    `chmod 0640 '${RUNTIME.configPath}.candidate'`,
    "resource_restore_commands=''",
    ...resourceSwitchCommands(bundle, RUNTIME.baseDir, "check"),
    `restore_resources() { eval "$resource_restore_commands"; }`,
    "trap restore_resources EXIT HUP INT TERM",
    `bird -p -c '${RUNTIME.configPath}.candidate'`,
  ].join("\n");
  return executeNodeCommand(node, command, { timeout: 15_000, input: config });
}

export async function applyStagedConfig(nodeInput: unknown, bundleInput: string | NodeConfigBundle = "", options: { signal?: AbortSignal } = {}): Promise<NodeCommandResult> {
  const node = normalizeNode(nodeInput);
  const bundle = validateBundle(bundleInput);
  if (node.transport === "agent") {
    const baseDirectory = node.deploymentMode === "include" ? path.posix.dirname(node.generatedConfigPath) : RUNTIME.baseDir;
    return executeNodeRpc(node, "bird.apply", {
      deploymentMode: node.deploymentMode,
      mainConfigPath: node.mainConfigPath,
      generatedConfigPath: node.generatedConfigPath,
      socketPath: node.socketPath,
      baseDirectory,
      config: bundle.main,
      resources: bundle.resources,
      removedResources: bundle.removedResources ?? [],
    }, 60_000, options.signal);
  }
  if (node.deploymentMode === "include") {
    const deviceCheck = await executeNodeCommand(node, [
      "set -eu",
      `test -r '${node.mainConfigPath}'`,
      activeDeviceCheckCommand(node.mainConfigPath),
    ].join("\n"), { timeout: 12_000 });
    if (!deviceCheck.ok) return deviceCheck;
    const activePath = node.generatedConfigPath;
    const directory = path.posix.dirname(activePath);
    const basename = path.posix.basename(activePath);
    const candidateLink = `${activePath}.candidate`;
    const rollbackLink = `${activePath}.rollback`;
    const switchLink = `${activePath}.switch`;
    const command = [
      "set -eu",
      `test -L '${candidateLink}'`,
      `current_kind=missing; current_target=''; current_file=''; current_backup='${activePath}.apply-backup.$$'; if [ -L '${activePath}' ]; then current_kind=symlink; current_target=$(readlink '${activePath}'); current_file=$(readlink -f '${activePath}'); elif [ -f '${activePath}' ]; then current_kind=file; current_file='${activePath}'; cp -p '${activePath}' "$current_backup"; fi`,
      `candidate_target=$(readlink '${candidateLink}')`,
      `candidate_file=$(readlink -f '${candidateLink}')`,
      "test -n \"$candidate_target\"",
      "test -n \"$candidate_file\"",
      ...resourceSwitchCommands(bundle, directory, "apply"),
      ...resourceRemovalCommands(bundle, directory),
      `rm -f '${rollbackLink}'; case "$current_kind" in symlink) ln -sfn "$current_target" '${rollbackLink}';; file) cp -p "$current_backup" '${rollbackLink}';; esac`,
      `ln -sfn "$candidate_target" '${switchLink}'`,
      `mv -f '${switchLink}' '${activePath}'`,
      `cleanup_versions() { for file in '${directory}/versions/'${basename}.*.conf '${directory}/versions/'${basename}.*.conf.tmp; do [ -e "$file" ] || continue; file_target=$(readlink -f "$file"); if [ "$file_target" != "$candidate_file" ] && [ "$file_target" != "$current_file" ]; then rm -f -- "$file"; fi; done; }`,
      `if birdc -s '${node.socketPath}' 'configure check' && birdc -s '${node.socketPath}' configure; then cleanup_versions || true; rm -f "$current_backup"; exit 0; fi`,
      ...resourceRollbackCommands(bundle, directory),
      `rm -f '${activePath}'; case "$current_kind" in symlink) ln -sfn "$current_target" '${switchLink}'; mv -f '${switchLink}' '${activePath}';; file) cp -p "$current_backup" '${activePath}';; esac; rm -f "$current_backup"`,
      `birdc -s '${node.socketPath}' configure >/dev/null 2>&1 || true`,
      "exit 1",
    ].join("\n");
    return executeNodeCommand(node, command, { timeout: 20_000 });
  }
  const command = [
    "set -eu",
    ...resourceSwitchCommands(bundle, RUNTIME.baseDir, "apply"),
    ...resourceRemovalCommands(bundle, RUNTIME.baseDir),
    `test -f '${RUNTIME.configPath}.candidate'`,
    `if [ -f '${RUNTIME.configPath}' ]; then cp -a '${RUNTIME.configPath}' '${RUNTIME.configPath}.rollback'; else rm -f '${RUNTIME.configPath}.rollback'; fi`,
    `mv -f '${RUNTIME.configPath}.candidate' '${RUNTIME.configPath}'`,
    `if [ "$(id -u)" -eq 0 ]; then chown bird:bird '${RUNTIME.configPath}'; fi; chmod 0640 '${RUNTIME.configPath}'`,
    `if [ -S '${RUNTIME.socketPath}' ] && birdc -s '${RUNTIME.socketPath}' 'show status' >/dev/null 2>&1; then status=0; birdc -s '${RUNTIME.socketPath}' configure || status=$?; else rm -f '${RUNTIME.socketPath}' '${RUNTIME.pidPath}'; status=0; bird -c '${RUNTIME.configPath}' -s '${RUNTIME.socketPath}' -P '${RUNTIME.pidPath}' -u bird -g bird || status=$?; fi`,
    "if [ \"$status\" -eq 0 ]; then exit 0; fi",
    ...resourceRollbackCommands(bundle, RUNTIME.baseDir),
    `if [ -f '${RUNTIME.configPath}.rollback' ]; then cp -a '${RUNTIME.configPath}.rollback' '${RUNTIME.configPath}'; if [ -S '${RUNTIME.socketPath}' ]; then birdc -s '${RUNTIME.socketPath}' configure >/dev/null 2>&1 || true; fi; else rm -f '${RUNTIME.configPath}'; fi`,
    "exit 1",
  ].join("\n");
  return executeNodeCommand(node, command, { timeout: 20_000 });
}

export async function rollbackNode(nodeInput: unknown, bundleInput: string | NodeConfigBundle = "", options: { signal?: AbortSignal } = {}): Promise<NodeCommandResult> {
  const node = normalizeNode(nodeInput);
  const bundle = validateBundle(bundleInput);
  if (node.transport === "agent") {
    const baseDirectory = node.deploymentMode === "include" ? path.posix.dirname(node.generatedConfigPath) : RUNTIME.baseDir;
    return executeNodeRpc(node, "bird.rollback", {
      deploymentMode: node.deploymentMode,
      mainConfigPath: node.mainConfigPath,
      generatedConfigPath: node.generatedConfigPath,
      socketPath: node.socketPath,
      baseDirectory,
      config: bundle.main,
      resources: bundle.resources,
      removedResources: bundle.removedResources ?? [],
    }, 60_000, options.signal);
  }
  if (node.deploymentMode === "include") {
    const activePath = node.generatedConfigPath;
    const rollbackLink = `${activePath}.rollback`;
    const switchLink = `${activePath}.switch`;
    const command = [
      "set -eu",
      `current_kind=missing; current_target=''; current_backup='${activePath}.rollback-backup.$$'; if [ -L '${activePath}' ]; then current_kind=symlink; current_target=$(readlink '${activePath}'); elif [ -f '${activePath}' ]; then current_kind=file; cp -p '${activePath}' "$current_backup"; fi`,
      `rollback_kind=missing; rollback_target=''; if [ -L '${rollbackLink}' ]; then rollback_kind=symlink; rollback_target=$(readlink '${rollbackLink}'); elif [ -f '${rollbackLink}' ]; then rollback_kind=file; fi`,
      `test "$rollback_kind" != missing`,
      ...resourceRollbackCommands(bundle, path.posix.dirname(activePath)),
      `rm -f '${activePath}'; if [ "$rollback_kind" = symlink ]; then ln -sfn "$rollback_target" '${switchLink}'; mv -f '${switchLink}' '${activePath}'; else cp -p '${rollbackLink}' '${activePath}'; fi`,
      `if birdc -s '${node.socketPath}' 'configure check' && birdc -s '${node.socketPath}' configure; then rm -f '${rollbackLink}'; case "$current_kind" in symlink) ln -sfn "$current_target" '${rollbackLink}';; file) cp -p "$current_backup" '${rollbackLink}';; esac; rm -f "$current_backup"; exit 0; fi`,
      `rm -f '${activePath}'; case "$current_kind" in symlink) ln -sfn "$current_target" '${switchLink}'; mv -f '${switchLink}' '${activePath}';; file) cp -p "$current_backup" '${activePath}';; esac; rm -f "$current_backup"`,
      `birdc -s '${node.socketPath}' configure >/dev/null 2>&1 || true`,
      "exit 1",
    ].join("\n");
    return executeNodeCommand(node, command, { timeout: 20_000 });
  }
  const command = [...resourceRollbackCommands(bundle, RUNTIME.baseDir), `if [ -f '${RUNTIME.configPath}.rollback' ]; then cp -a '${RUNTIME.configPath}.rollback' '${RUNTIME.configPath}'; bird -p -c '${RUNTIME.configPath}'; if [ -S '${RUNTIME.socketPath}' ]; then birdc -s '${RUNTIME.socketPath}' configure; else bird -c '${RUNTIME.configPath}' -s '${RUNTIME.socketPath}' -P '${RUNTIME.pidPath}' -u bird -g bird; fi; else if [ -S '${RUNTIME.socketPath}' ]; then birdc -s '${RUNTIME.socketPath}' down || true; fi; rm -f '${RUNTIME.configPath}'; fi`].join("\n");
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
