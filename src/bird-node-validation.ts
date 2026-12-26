import type { Inventory, KernelProtocol } from "../packages/contracts/src/inventory.js";
import { scopedNodeIds, type NodeScopedResource } from "../packages/contracts/src/resource-scope.js";
import { assertValidation } from "./bird-normalize-common.js";
import { FAMILIES, masterTable, NodeRoutingTables } from "./bird-routing-tables.js";
import { sourcePolicyNames, validateNodeSourcePolicies } from "./bird-source-policy.js";
import { ospfNodeHasAreas, ospfProtocolName } from "./ospf.js";

/** Validation treats each collection as a set. Keep global records once
 * and visit an explicitly scoped item only on its target nodes. */
function indexScope<T extends NodeScopedResource>(items: readonly T[]) {
  const global: T[] = [];
  const local = new Map<string, T[]>();
  for (const item of items) {
    const ids = scopedNodeIds(item);
    if (!ids) global.push(item);
    else for (const id of ids) {
      const bucket = local.get(id);
      if (bucket) bucket.push(item);
      else local.set(id, [item]);
    }
  }
  return (id: string): readonly T[] => {
    const bucket = local.get(id);
    return bucket ? global.length ? [...global, ...bucket] : bucket : global;
  };
}

function validateKernelOwners(
  nodeName: string, kernels: readonly KernelProtocol[], sourceBird: Set<string>, sourceLinux: Set<number>,
): void {
  const bird = new Set<string>(), linux = new Set<string>();
  for (const kernel of kernels) {
    if (!kernel.enabled) continue;
    for (const family of FAMILIES) {
      if (!kernel[family]) continue;
      const table = kernel.tables?.[family]?.name ?? masterTable(family);
      const linuxId = kernel.table ?? 254;
      // BIRD table symbols are unique per node. Linux table numbers can
      // be shared by the two address families of a dual-stack protocol.
      const linuxKey = `${family}:${linuxId}`;
      assertValidation(!bird.has(table), `节点 ${nodeName} 的 BIRD 表 ${table} 已有 Kernel 同步协议，请选择独立 BIRD 表`);
      assertValidation(!linux.has(linuxKey), `节点 ${nodeName} 的 Linux ${family} 表 ${kernel.table ?? "main"} 已有 Kernel 同步协议`);
      assertValidation(
        family !== "ipv4" || !(sourceBird.has(table) || sourceLinux.has(linuxId)),
        `节点 ${nodeName} 的 Kernel 路由表与源地址出口映射冲突`,
      );
      bird.add(table);
      linux.add(linuxKey);
    }
  }
}

export function validateNodeResources(state: Inventory): void {
  const sessions = indexScope(state.sessions);
  const policies = indexScope([...state.defines, ...state.functions, ...state.filters]);
  const rpki = indexScope(state.rpki.filter((item) => item.enabled));
  const pipes = indexScope(state.pipeProtocols);
  const statics = indexScope(state.staticProtocols);
  const directs = indexScope(state.directProtocols.filter((item) => item.enabled));
  const kernels = indexScope(state.kernelProtocols);
  const sourcePolicies = indexScope(state.sourcePolicies);
  const ospf = indexScope(state.ospfDomains.flatMap((domain) => domain.nodeConfigs
    .filter((config) => config.enabled && ospfNodeHasAreas(domain, config.nodeId))
    .flatMap((config) => config.versions.map((version) => ({
      nodeId: config.nodeId, name: ospfProtocolName(domain, version),
    }))),
  ));

  for (const { id, name } of state.nodes) {
    const nodeSessions = sessions(id);
    const nodePipes = pipes(id), nodeKernels = kernels(id), nodeStatics = statics(id);
    const nodeSources = sourcePolicies(id);
    assertValidation(new Set(nodeSessions.map((item) => item.peerId)).size === nodeSessions.length, `节点 ${name} 对同一 Peer 存在多个会话`);
    assertValidation(new Set(nodeSessions.map((item) => item.protocolName)).size === nodeSessions.length, `节点 ${name} 的协议名称重复`);

    const tables = new NodeRoutingTables(nodePipes, nodeStatics, nodeKernels);
    tables.addSessions(nodeSessions);
    const symbols = new Set<string>();
    function reserve(symbol: string) {
      assertValidation(!symbols.has(symbol), `节点 ${name} 的 BIRD 全局标识符冲突：${symbol}`);
      symbols.add(symbol);
    }
    const sourceBird = new Set<string>(), sourceLinux = new Set<number>();
    for (const policy of nodeSources) {
      for (const group of policy.groups) {
        const names = sourcePolicyNames(policy, group);
        tables.reference(names.table, "ipv4");
        for (const symbol of [names.filter, names.pipe, names.staticProtocol, names.kernelProtocol]) reserve(symbol);
        if (!policy.enabled) continue;
        sourceBird.add(names.table);
        sourceLinux.add(group.kernelTable);
      }
    }
    validateKernelOwners(name, nodeKernels, sourceBird, sourceLinux);
    validateNodeSourcePolicies(name, nodeSources);

    for (const table of tables.names.keys()) reserve(table);
    for (const item of policies(id)) reserve(item.name);
    for (const item of nodeSessions) reserve(item.protocolName);
    for (const item of ospf(id)) reserve(item.name);
    for (const item of directs(id)) reserve(item.name);
    for (const item of nodePipes) if (item.enabled) reserve(item.name);
    for (const item of nodeStatics) reserve(item.name);
    for (const item of nodeKernels) {
      if (!item.enabled) continue;
      if (item.ipv4 && item.ipv6) {
        reserve(`${item.name}4`);
        reserve(`${item.name}6`);
      } else reserve(item.name);
    }
    for (const item of rpki(id)) {
      reserve(item.name);
      if (item.roa4Table) reserve(item.roa4Table);
      if (item.roa6Table) reserve(item.roa6Table);
      if (item.sourceType === "file") {
        if (item.roa4Table) reserve(`${item.name}_v4`);
        if (item.roa6Table) reserve(`${item.name}_v6`);
      }
    }
  }
}
