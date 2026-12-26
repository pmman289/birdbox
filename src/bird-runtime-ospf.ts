import type { OspfProtocolRuntime, OspfRuntimeResult, OspfNeighborRuntime } from "../packages/contracts/src/api.js";
import { representativeOspfState } from "../packages/contracts/src/ospf-neighbor.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { normalizeId, normalizeNode } from "./bird-normalize-common.js";
import { parseRouteDetails } from "./bird-runtime-parser.js";
import { executeNodeCommand, executeNodeRpc } from "./node-executor.js";
import { inspectionTimeout } from "./bird-runtime-inspection.js";
import { routePageCommand } from "./bird-runtime-routes.js";
import { redactDiagnostic } from "./secret-redaction.js";
import { parseOspfProtocolRuntime } from "./ospf-runtime-details.js";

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
  return { state: representativeOspfState(states), neighbors: states.length };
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
  if (!raw.trim()) return "节点 OSPF 运行态状态标记不完整";
  if (OSPF_STATUS_KEYS.some((key) => statuses[key] === undefined)) return "节点 OSPF 运行态状态标记不完整";
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const unexpected = lines.length !== OSPF_STATUS_KEYS.length || !Object.values(statuses).every(Number.isSafeInteger) || lines.some((line) => !/^(neighbors|v2count|v2routes|v3count|v3routes|interfaces)=-?\d+$/.test(line));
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
  } catch (error) {
    signal?.throwIfAborted();
    return { state: "error", areas: [], raw: "", error: error instanceof Error ? redactDiagnostic(error.message) : "协议检查失败" };
  }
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
  const boundedTimeout = inspectionTimeout(timeoutMs);
  const detailsTimeout = Math.min(boundedTimeout, 10_000);
  const [protocol2, protocol3, result] = await Promise.all([
    inspectOspfProtocolRuntime(node, v2, detailsTimeout, signal),
    inspectOspfProtocolRuntime(node, v3, detailsTimeout, signal),
    node.transport === "agent"
      ? executeNodeRpc(node, "bird.ospf", { socketPath: node.socketPath, v2, v3 }, boundedTimeout, signal)
      : executeNodeCommand(node, ospfCommand(node, v2, v3), { timeout: Math.min(boundedTimeout, 15_000), signal }),
  ]);
  signal?.throwIfAborted();
  const [payload = "", statusRaw, extra] = result.stdout.split("---BIRDBOX-OSPF-STATUS---", 3);
  const [neighbors = "", v2count = "", v2routes = "", v3count = "", v3routes = "", interfaces = ""] = payload.split(/---BIRDBOX-OSPF-(?:V2-COUNT|V2-ROUTES|V3-COUNT|V3-ROUTES|INTERFACES)---/);
  const statuses = parseOspfCommandStatuses(statusRaw ?? "");
  const statusError = extra !== undefined ? "节点 OSPF 运行态状态标记无效"
    : statusRaw === undefined ? null : ospfStatusMarkerError(statusRaw, statuses);
  const routes4 = parseRouteDetails(v2routes, "ipv4");
  const routes6 = parseRouteDetails(v3routes, "ipv6");
  const reachable = !statusError && result.ok && !statuses.neighbors && !statuses.interfaces;
  return {
    reachable,
    error: reachable ? null : statusError || redactDiagnostic(result.stderr || "节点不可达"),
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
  const query = (name: string, command: string) => `${name}=$(${command}); ${name}_status=$?`;
  const birdc = (command: string) => `birdc -s '${node.socketPath}' '${command}' 2>&1`;
  const preview = (protocolName: string, table: string) => routePageCommand(node, {
    protocolName, direction: "import", table, limit: 200, offset: 0,
  });
  return [
    "set +e",
    query("neighbors", birdc("show ospf neighbors")),
    query("v2count", birdc(`show route protocol ${v2} count`)),
    query("v3count", birdc(`show route protocol ${v3} count`)),
    // Keep only a bounded page in shell variables, and preserve each
    // birdc status so a failed version does not hide its healthy sibling.
    query("v2routes", preview(v2, "master4")),
    query("v3routes", preview(v3, "master6")),
    query("interfaces", "ip -o link show 2>/dev/null"),
    `interfaces=$(printf '%s\\n' "$interfaces" | sed -n 's/^[0-9]*: \\([^:@]*\\).*$/\\1/p')`,
    "printf '%s\\n---BIRDBOX-OSPF-V2-COUNT---\\n%s\\n---BIRDBOX-OSPF-V2-ROUTES---\\n%s\\n---BIRDBOX-OSPF-V3-COUNT---\\n%s\\n---BIRDBOX-OSPF-V3-ROUTES---\\n%s\\n---BIRDBOX-OSPF-INTERFACES---\\n%s\\n---BIRDBOX-OSPF-STATUS---\\nneighbors=%s\\nv2count=%s\\nv2routes=%s\\nv3count=%s\\nv3routes=%s\\ninterfaces=%s\\n' \"$neighbors\" \"$v2count\" \"$v2routes\" \"$v3count\" \"$v3routes\" \"$interfaces\" \"$neighbors_status\" \"$v2count_status\" \"$v2routes_status\" \"$v3count_status\" \"$v3routes_status\" \"$interfaces_status\"",
  ].join("\n");
}
