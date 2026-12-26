import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { assertValidation, normalizeNode } from "./bird-normalize-common.js";

// Stable public surface for existing HTTP handlers and inventory clients.
export { ACTIVE_BIRD_INCLUDE_AWK, ACTIVE_BIRD_DEVICE_AWK } from "./bird-include.js";
export { applyStagedConfig, checkIncludeNodeAccess, rollbackNode, stageAndValidate } from "./bird-runtime-deployment.js";
export {
  inspectNode, inspectProtocolDetails, setProtocolState, startProtocol, stopProtocol, type ProtocolDetailsResult,
} from "./bird-runtime-inspection.js";
export { inspectOspfRuntime, parseOspfNeighborDetails, parseOspfSectionByTable } from "./bird-runtime-ospf.js";
export { inspectProtocolRoutes, inspectRoutePath, type RoutePathResult } from "./bird-runtime-routes.js";
export type { OspfRuntimeResult, OspfNeighborRuntime, OspfRouteRuntime } from "../packages/contracts/src/api.js";
export {
  configureManagedSsh, configureAgentBroker, executeNodeCommand, executeNodeRpc, runOnNode,
  type NodeCommandResult, type NodeExecutorOptions,
} from "./node-executor.js";

export async function loadSeedNodes(nodesPath: string): Promise<ManagedNode[]> {
  const content = await fs.readFile(nodesPath, "utf8");
  const input = JSON.parse(content) as unknown;
  assertValidation(Array.isArray(input), "受管节点配置必须是数组");
  return input.map(normalizeNode);
}

export async function saveJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const data = JSON.stringify(value, null, 2);
  assertValidation(data !== undefined, "无法保存非 JSON 数据");
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.birdbox-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
