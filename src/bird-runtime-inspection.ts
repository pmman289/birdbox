import type { NodeRuntime } from "../packages/contracts/src/api.js";
import { assertValidation, normalizeId, normalizeNode } from "./bird-normalize-common.js";
import { extractProtocolDetails, parseProtocolStatuses } from "./bird-runtime-parser.js";
import { executeNodeCommand, executeNodeRpc, type NodeCommandResult } from "./node-executor.js";
import { redactDiagnostic } from "./secret-redaction.js";

export interface ProtocolDetailsResult {
  ok: boolean;
  output: string;
  error: string | null;
}

export function inspectionTimeout(timeoutMs: number): number {
  assertValidation(Number.isFinite(timeoutMs), "节点检查超时不合法");
  return Math.max(250, Math.min(Math.ceil(timeoutMs), 120_000));
}

/** Older birdc output may have no greeting. When present its daemon
 * version is independent of the parser found on the management PATH. */
export function incompatibleBirdDaemon(raw: string): boolean {
  const greeting = raw.match(/^[ \t]*(?:0001[ -])?BIRD[ \t]+(\d+)\.[^\s]*[ \t]+ready\.?[ \t]*\r?$/mi);
  return !!greeting && greeting[1] !== "2";
}

export async function inspectNode(nodeInput: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<NodeRuntime> {
  const node = normalizeNode(nodeInput);
  const boundedTimeout = inspectionTimeout(timeoutMs);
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
  signal?.throwIfAborted();
  const [payload = "", status, extra] = result.stdout.split("---BIRDBOX-STATUS---", 3);
  const [version = "", raw = ""] = payload.split("---BIRDBOX---", 2);
  // Legacy Agents do not emit the per-command status block.
  const marker = status?.trim().match(/^version=(-?\d+)\r?\nprotocols=(-?\d+)$/);
  const invalid = status !== undefined && (!marker || extra !== undefined);
  const badVersion = marker && marker[1] !== "0";
  const reachable = result.ok && !invalid && !badVersion && (!marker || marker[2] === "0");
  const diagnostic = [result.stderr, invalid ? "节点运行态状态标记无效" : badVersion ? version : raw]
    .map(value => value.trim()).filter(Boolean).join("\n");
  return {
    nodeId: node.id, reachable,
    bird2: !badVersion && /BIRD version 2\./.test(version) && !incompatibleBirdDaemon(raw),
    version: version.trim() || null,
    protocols: parseProtocolStatuses(raw),
    error: reachable ? null : redactDiagnostic(diagnostic || "节点不可达"),
    raw: raw.trim(),
  };
}

/** Read the verbose BIRD details for one configured protocol. */
export async function inspectProtocolDetails(nodeInput: unknown, protocolNameInput: unknown, timeoutMs = 20_000, signal?: AbortSignal): Promise<ProtocolDetailsResult> {
  const node = normalizeNode(nodeInput);
  const protocolName = normalizeId(protocolNameInput, "BGP 协议名称");
  const timeout = inspectionTimeout(timeoutMs);
  const result = node.transport === "agent"
    ? await executeNodeRpc(node, "bird.protocol", { socketPath: node.socketPath, protocolName }, timeout, signal)
    : await executeNodeCommand(node, `birdc -s '${node.socketPath}' -v 'show protocols all "${protocolName}"' 2>&1`,
      { timeout: Math.min(timeout, 15_000), maxBuffer: 512 * 1024, signal });
  signal?.throwIfAborted();
  const output = extractProtocolDetails(result.stdout, protocolName);
  const missing = result.ok && !output && result.stdout.trim() !== "";
  return {
    ok: result.ok && !missing, output,
    error: missing ? "未找到请求的 BIRD 协议" : result.ok ? null : redactDiagnostic(result.stderr || result.stdout || "无法读取 BIRD 协议详情"),
  };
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
