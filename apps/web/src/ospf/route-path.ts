import type { RoutePathEntry, RoutePathResponse } from "@birdbox/contracts/api";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import type { EditorLink } from "./domain-draft";
import { noRoute, routeAction } from "../shared/route-evidence";

export type PathNode = Pick<ManagedNode, "id" | "name" | "routerId" | "igpAddress">;

export interface PathStep {
  nodeId: string;
  route: RoutePathEntry;
  nextNodeId: string | null;
  linkId: string | null;
  table: string;
  checkedAt?: string;
  alternatives: RoutePathEntry[];
}

export interface PathResult {
  steps: PathStep[];
  error: string;
  notice?: string;
  retryable?: boolean;
}

interface TraceOptions {
  nodes: readonly PathNode[];
  links: readonly EditorLink[];
  startNodeId: string;
  target: string;
  signal: AbortSignal;
  read: (id: string, target: string, signal: AbortSignal) => Promise<RoutePathResponse>;
}

interface Endpoint {
  linkId: string;
  remoteId: string;
  addresses: Set<string>;
}

function addressKey(raw: string): string {
  const address = raw.split("%", 1)[0] ?? "";
  if (!address.includes(":")) return address;
  // BIRD can compress IPv6 addresses differently from the inventory.
  try { return new URL(`http://[${address}]/`).hostname; }
  catch { return address.toLowerCase(); }
}

function indexEndpoints(nodes: Map<string, PathNode>, links: readonly EditorLink[]) {
  const endpoints = new Map<string, Endpoint[]>();
  const key = (id: string, name: string) => `${id}\0${name}`;
  function add(id: string, name: string, remoteId: string, linkId: string, options: EditorLink["localOptions"]) {
    const remote = nodes.get(remoteId);
    if (!name || !remote) return;
    const addresses = new Set(options?.neighbors?.map(peer => addressKey(peer.address)));
    if (remote.igpAddress) addresses.add(addressKey(remote.igpAddress));
    const group = endpoints.get(key(id, name)) ?? [];
    group.push({ linkId, remoteId, addresses });
    endpoints.set(key(id, name), group);
  }
  for (const link of links) {
    add(link.from, link.localInterface, link.to, link.id, link.localOptions ?? link.options);
    add(link.to, link.remoteInterface, link.from, link.id, link.remoteOptions ?? link.options);
  }
  return (id: string, name: string | null, address: string): Endpoint | undefined => {
    if (!name) return;
    const group = endpoints.get(key(id, name));
    if (!group || group.length === 1) return group?.[0];
    // A shared interface may have several OSPF neighbors. Only a unique match
    // justifies following a link to another managed router.
    const nextHop = addressKey(address);
    const matches = group.filter(endpoint => endpoint.addresses.has(nextHop));
    return matches.length === 1 ? matches[0] : undefined;
  };
}

/** Capture one topology for all hops. A failure further along the path keeps
 * the confirmed prefix visible and explicitly identifies where tracing stopped. */
export async function traceRoutePath(options: TraceOptions): Promise<PathResult> {
  const { startNodeId, target, signal, read } = options;
  const nodes = new Map(options.nodes.map(node => [node.id, node]));
  const endpoint = indexEndpoints(nodes, options.links);
  const steps: PathStep[] = [];
  const visited = new Set<string>();
  let id = startNodeId;
  for (;;) {
    signal.throwIfAborted();
    const at = nodes.get(id)?.name ?? id;
    if (visited.has(id)) return { steps, error: `路径在 ${at} 形成环路，已停止查询` };
    if (steps.length >= 16) return { steps, error: "路径超过 16 跳，已停止继续查询" };
    visited.add(id);
    let response: RoutePathResponse;
    try {
      response = await read(id, target, signal);
    } catch (cause) {
      signal.throwIfAborted();
      const error = cause instanceof Error ? cause.message : "路径查询失败";
      return { steps, error: `${at} · ${error}`, retryable: true };
    }
    signal.throwIfAborted();
    if (response?.node?.id !== id || (response.target && response.target !== target)) {
      return { steps, error: `${at} 返回的节点信息或目标不匹配` };
    }
    if (response.status === "unparsed" || !Array.isArray(response.routes)
      || response.routes.some(item => typeof item?.summary !== "string" || !Array.isArray(item.nextHops))) {
      return { steps, error: `${at} · ${response.error || "未能解析节点返回的路由内容"}` };
    }
    const selected = response.routes.filter(item => /(?:^|\s)\*(?:\s|$)/.test(item.summary));
    const route = selected[0] ?? response.routes[0];
    if (noRoute(response)) return { steps, error: "", notice: `${at} · ${response.table} 没有匹配路由` };
    if (response.reachable === false || !route || response.error) {
      return { steps, error: `${at} · ${response.error || "没有找到到达该目标 IP 的路径"}`, retryable: true };
    }
    const step: PathStep = { nodeId: id, route, nextNodeId: null, linkId: null, table: response.table,
      checkedAt: response.checkedAt, alternatives: response.routes.filter(item => item !== route) };
    steps.push(step);
    if ((response.routes.length > 1 || response.truncated) && selected.length !== 1) {
      return { steps, error: `${at} 存在多条候选路由，无法唯一确定选路，已停止绘制` };
    }
    if (routeAction(route)) return { steps, error: "" };
    if (route.nextHops.length > 1) {
      return { steps, error: `${at} 存在多个下一跳，无法唯一绘制拓扑路径` };
    }
    const hop = route.nextHops[0];
    if (!hop?.address) return { steps, error: "" };
    const edge = endpoint(id, hop.interface, hop.address);
    if (!edge) return { steps, error: `${at} 的下一跳无法唯一对应到当前 OSPF 拓扑，已停止绘制` };
    step.nextNodeId = edge.remoteId;
    step.linkId = edge.linkId;
    id = edge.remoteId;
  }
}
