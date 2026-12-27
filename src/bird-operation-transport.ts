import {
  isBirdControl, isServiceOperation, routePageSize, type BirdOperation, type BirdOptions,
} from "../packages/contracts/src/bird-operations.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { shellSingleQuote } from "../packages/contracts/src/setup-command.js";
import { birdLock } from "./bird-deployment-lock.js";
import { stableBirdCommand } from "./bird-file-transaction.js";
import { instancePaths, guardDisk, type BirdDiskGuard } from "./bird-file-report.js";
import { serviceCommand } from "./bird-service-command.js";
import { activeConfigPath } from "./bird-normalize-common.js";
import { birdCommand, type BirdCommand } from "./bird-operation-command.js";
import { pageBirdRouteOutput } from "./bird-runtime-routes.js";
import { fail } from "./errors.js";
import { executeNodeCommand, executeNodeRpc, type NodeCommandResult } from "./node-executor.js";

export interface BirdControlChecks {
  disk?: BirdDiskGuard;
  binding?: string;
}

function legacyCommand(node: ManagedNode, command: BirdCommand, disk?: string, binding?: string) {
  const { op, args, text } = command;
  if (op === "disk-check") {
    const file = node.deploymentMode === "include" ? node.mainConfigPath : activeConfigPath(node);
    return `bird -p -c ${shellSingleQuote(file)} 2>&1`;
  }
  if (op === "routes" && args.summary !== "count") {
    return pageBirdRouteOutput(node, text, { offset: (Number(args.page ?? 1) - 1) * routePageSize, limit: routePageSize }, true);
  }
  const run = isServiceOperation(op) ? serviceCommand(node, op, args, binding)
    : `birdc -s ${shellSingleQuote(node.socketPath)} -v ${shellSingleQuote(text)} 2>&1`;
  if (!isBirdControl(op)) return run;
  const rescue = op === "service-stop" || op === "service-restart";
  const protect = rescue || op === "down" || op === "graceful-restart" || op === "configure" || op === "configure-soft";
  return `set -eu
${birdLock(activeConfigPath(node))}
${protect ? stableBirdCommand(node, rescue) : ""}
${disk ?? ""}
${run}`;
}

/** Reconstruct text at the last boundary. Never accept an object with a
 * client-provided command line, even from internal service callers. */
export async function runBirdOperation(
  node: ManagedNode, op: BirdOperation, options: BirdOptions, signal?: AbortSignal, checks: BirdControlChecks = {},
): Promise<NodeCommandResult> {
  const command = birdCommand(op, options);
  const paths = instancePaths(node);
  const write = isBirdControl(op);
  const loadDisk = op === "configure" || op === "configure-soft" || op === "service-start" || op === "service-restart";
  const { disk: guard, binding } = checks;
  if (!!binding !== (write && isServiceOperation(op))) fail(409, "服务变更必须核对原服务绑定", "BIRD_SERVICE_UNBOUND");
  if (!!guard !== loadDisk) fail(409, "本操作与磁盘核对信息不匹配", "BIRD_FILE_REPLY_INVALID");
  const timeout = write || op === "config-check" || op === "disk-check" ? 65_000 : 25_000;
  if (node.transport === "agent") {
    return executeNodeRpc(node, write ? "bird.control" : "bird.query", { ...paths, op, args: command.args, ...(guard && { guard }), ...(binding && { binding }) }, timeout, signal);
  }
  const disk = guard ? guardDisk(node, guard) : undefined;
  return executeNodeCommand(node, legacyCommand(node, command, disk?.command, binding), { input: disk?.input, timeout, maxBuffer: 2 * 1024 * 1024, signal });
}
