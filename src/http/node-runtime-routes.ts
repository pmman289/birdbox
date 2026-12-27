import type { FastifyPluginAsync } from "fastify";
import type {
  DashboardRuntimeResponse,
  OspfRuntimeResponse,
  RoutePathResponse,
  ChangeEvent,
} from "../../packages/contracts/src/api.js";
import type { ManagedNode } from "../../packages/contracts/src/inventory.js";
import type { InventoryStore } from "../store.js";
import {
  executeNodeCommand,
  executeNodeRpc,
  inspectNode,
  inspectOspfRuntime,
  inspectRoutePath,
  type OspfRuntimeResult,
} from "../bird.js";
import { ospfDomainNodeIds, ospfProtocolName } from "../ospf.js";
import { configForNode, findNode } from "../inventory-domain.js";
import { mapRuntimeNodes, timedRead, RUNTIME_READ_TIMEOUT_MS } from "../runtime-query.js";
import { fail } from "../errors.js";
import { jsonReply, readSignal } from "./admin-json.js";

interface NodeRuntimeOptions {
  store: InventoryStore;
  getEvents(): ChangeEvent[];
  inspectOspfRuntime?: typeof inspectOspfRuntime;
  ospfRuntimeTimeoutMs?: number;
}

const OSPF_RUNTIME_NODE_TIMEOUT_MS = 12_000;

function emptyOspfRuntime(error: string): OspfRuntimeResult {
  return {
    reachable: false,
    error,
    v2: { state: null, neighbors: 0, routes: null },
    v3: { state: null, neighbors: 0, routes: null },
    neighbors: [],
    routes: [],
    routesTruncated: false,
    interfaces: [],
  };
}

async function inspectOspfRuntimeBounded(
  node: ManagedNode,
  protocolNames: { v2: string; v3: string },
  timeoutMs = OSPF_RUNTIME_NODE_TIMEOUT_MS,
  inspector: typeof inspectOspfRuntime = inspectOspfRuntime,
  parent?: AbortSignal,
): Promise<OspfRuntimeResult> {
  try {
    return await timedRead(
      timeoutMs,
      signal => inspector(node, protocolNames, timeoutMs, signal),
      "节点 OSPF 运行态检查超时",
      parent,
    );
  } catch (error) {
    return emptyOspfRuntime(error instanceof Error ? error.message : "节点 OSPF 运行态检查失败");
  }
}

export const nodeRuntimeRoutes: FastifyPluginAsync<NodeRuntimeOptions> = async (app, options) => {
  app.get<{ Params: { nodeId: string } }>("/api/nodes/:nodeId/runtime", async (request, reply) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(request.params.nodeId)) fail(404, "接口不存在");
    const state = await options.store.read();
    const node = findNode(state, request.params.nodeId);
    const payload: DashboardRuntimeResponse = {
      nodeId: node.id,
      inventoryRevision: options.store.revisionOf(state),
      runtime: await timedRead(
        RUNTIME_READ_TIMEOUT_MS,
        signal => inspectNode(node, RUNTIME_READ_TIMEOUT_MS, signal),
        undefined,
        readSignal(reply),
      ),
      sessions: state.sessions.filter(session => session.nodeId === node.id),
      config: configForNode(state, node),
      events: options.getEvents(),
    };
    return jsonReply(reply, 200, payload);
  });

  app.get<{ Params: { nodeId: string } }>("/api/nodes/:nodeId/interfaces", async (request, reply) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(request.params.nodeId)) fail(404, "接口不存在");
    const state = await options.store.read();
    const node = findNode(state, request.params.nodeId);
    const result =
      node.transport === "agent"
        ? await executeNodeRpc(node, "system.interfaces", {}, 15_000, readSignal(reply))
        : await executeNodeCommand(
            node,
            'interfaces_raw=$(ip -o link show 2>/dev/null); interfaces_status=$?; [ "$interfaces_status" -eq 0 ] || exit "$interfaces_status"; printf \'%s\\n\' "$interfaces_raw" | sed -n \'s/^[0-9]*: \\([^:@]*\\).*$/\\1/p\'',
            { timeout: 10_000, signal: readSignal(reply) },
          );
    if (!result.ok) fail(502, result.stderr || "无法读取节点接口");
    const interfaces = result.stdout
      .split(/\r?\n/)
      .map((item: string) => item.trim())
      .filter((item: string) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(item));
    return jsonReply(reply, 200, { nodeId: node.id, interfaces: [...new Set(interfaces)] });
  });

  app.get<{
    Params: { nodeId: string };
    Querystring: { target?: string };
  }>("/api/nodes/:nodeId/route-path", async (request, reply) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(request.params.nodeId)) fail(404, "接口不存在");
    const state = await options.store.read();
    const node = findNode(state, request.params.nodeId);
    const target = String(request.query.target ?? "").trim();
    if (!target) fail(400, "目标 IP 地址不能为空");
    const result = await inspectRoutePath(node, target, readSignal(reply));
    const payload: RoutePathResponse = {
      status: result.status,
      checkedAt: new Date().toISOString(),
      node: { id: node.id, name: node.name },
      target: result.target,
      family: result.family,
      table: result.table,
      reachable: result.reachable,
      error: result.error,
      routes: result.routes,
      truncated: result.truncated,
      limit: result.limit,
    };
    return jsonReply(reply, 200, payload);
  });

  app.get<{ Params: { domainId: string } }>("/api/ospf/:domainId/runtime", async (request, reply) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(request.params.domainId)) fail(404, "接口不存在");
    const state = await options.store.read();
    const domain = state.ospfDomains.find(item => item.id === request.params.domainId);
    if (!domain) fail(404, "OSPF 域不存在");
    const protocolNames = { v2: ospfProtocolName(domain, "ospfv2"), v3: ospfProtocolName(domain, "ospfv3") };
    const nodeIds = ospfDomainNodeIds(domain);
    const byId = new Map(state.nodes.map(node => [node.id, node]));
    const results = await mapRuntimeNodes(nodeIds, readSignal(reply), async (nodeId, signal) => {
      const node = byId.get(nodeId);
      if (!node) return { nodeId, name: nodeId, runtime: emptyOspfRuntime("受管节点不存在") };
      const runtime = await inspectOspfRuntimeBounded(
        node,
        protocolNames,
        options.ospfRuntimeTimeoutMs,
        options.inspectOspfRuntime,
        signal,
      );
      return { nodeId, name: node.name, runtime };
    });
    return jsonReply(reply, 200, {
      domainId: domain.id,
      lastCheckedAt: new Date().toISOString(),
      nodes: results,
    } satisfies OspfRuntimeResponse);
  });
};
