import { normalizeBirdExtension, hasBirdExtension } from "./bird-extension.js";
import { inventoryLayout } from "./topology-layout.js";
import { validateNodeResources } from "./bird-node-validation.js";
import { normalizePipeProtocol } from "./bird-pipe.js";
import { assertExplicitProtocolResources } from "./inventory-safety.js";
import net from "node:net";
import { assertPolicySelection, policyBindings, resolveSession, resolveStaticDefine } from "./bird-bindings.js";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import {
  assertValidation,
  normalizeNode,
  normalizePeer,
} from "./bird-normalize-common.js";
import { normalizeDefine, normalizePolicyFilter, normalizePolicyFunction } from "./bird-policy-resources.js";
import { isExactPrefix } from "./bird-prefix.js";
import { normalizeRPKISource } from "./bird-rpki.js";
import { normalizeSession } from "./bird-session.js";
import { bindStaticPrefixes, normalizeStaticProtocol } from "./bird-static.js";
import { normalizeSourcePolicyEgress } from "./bird-source-policy.js";
import { normalizeIbgpDomain } from "./ibgp-domain.js";
import { validateResourceDependencyGraph } from "./bird-resource-dependencies.js";
import { normalizeOspfDomain, ospfDomainNodeIds } from "./ospf.js";
import { normalizeDirectProtocol, normalizeKernelProtocol } from "./bird-system-protocols.js";
import {
  resourceAppliesToNode,
  scopedNodeIds,
} from "../packages/contracts/src/resource-scope.js";

type UnknownRecord = Record<string, unknown>;

export interface InventoryValidationOptions {
  allowInvalidResourceDependencies?: boolean;
}

function record(value: unknown, message: string): UnknownRecord {
  assertValidation(value && typeof value === "object" && !Array.isArray(value), message);
  return value as UnknownRecord;
}

function list(input: UnknownRecord, key: string): unknown[] {
  const value = input[key] ?? [];
  assertValidation(Array.isArray(value), `${key} 必须是数组`);
  return value;
}

export function validateInventory(inputValue: unknown, options: InventoryValidationOptions = {}): Inventory {
  const input = record(inputValue, "资产数据不能为空");
  const nodes = list(input, "nodes").map(normalizeNode);
  const peers = list(input, "peers").map(normalizePeer);
  const defines = list(input, "defines").map(normalizeDefine);
  const functions = list(input, "functions").map(normalizePolicyFunction);
  const filters = list(input, "filters").map(normalizePolicyFilter);
  const rpki = list(input, "rpki").map(normalizeRPKISource);
  let staticProtocols = list(input, "staticProtocols").map(normalizeStaticProtocol);
  const directProtocols = list(input, "directProtocols").map((item) => normalizeDirectProtocol(item));
  const kernelProtocols = list(input, "kernelProtocols").map((item) => normalizeKernelProtocol(item));
  const pipeProtocols = list(input, "pipeProtocols").map(normalizePipeProtocol);
  assertValidation(new Set(pipeProtocols.map((item) => item.id)).size === pipeProtocols.length, "Pipe 资源 ID 重复");
  const sourcePolicies = list(input, "sourcePolicies").map(normalizeSourcePolicyEgress);
  const sessions = list(input, "sessions").map(normalizeSession);
  const ibgpDomains = list(input, "ibgpDomains").map(normalizeIbgpDomain);
  const ospfDomains = list(input, "ospfDomains").map(normalizeOspfDomain);
  assertValidation(new Set(nodes.map((item) => item.id)).size === nodes.length, "节点 ID 重复");
  assertValidation(nodes.filter((item) => item.transport === "local").length <= 1, "只能配置一个本机节点");
  const deploymentTargets = nodes
    .filter((item) => item.transport === "ssh")
    .map((item) => `${(item.sshHost ?? "").toLowerCase()}:${item.sshPort}:${item.generatedConfigPath}`);
  assertValidation(new Set(deploymentTargets).size === deploymentTargets.length, "多个节点不能使用同一个 SSH 配置部署目标");
  assertValidation(new Set(peers.map((item) => item.id)).size === peers.length, "Peer ID 重复");
  assertValidation(new Set(defines.map((item) => item.id)).size === defines.length, "Define ID 重复");
  assertValidation(new Set(functions.map((item) => item.id)).size === functions.length, "Function ID 重复");
  assertValidation(new Set(filters.map((item) => item.id)).size === filters.length, "Filter ID 重复");
  assertValidation(new Set(rpki.map((item) => item.id)).size === rpki.length, "RPKI 资源 ID 重复");
  assertValidation(new Set(staticProtocols.map((item) => item.id)).size === staticProtocols.length, "Static 资源 ID 重复");
  assertValidation(new Set(sourcePolicies.map((item) => item.id)).size === sourcePolicies.length, "源地址出口映射 ID 重复");
  const sessionById = new Map(sessions.map((item) => [item.id, item]));
  assertValidation(sessionById.size === sessions.length, "会话 ID 重复");
  assertValidation(new Set(ibgpDomains.map((item) => item.id)).size === ibgpDomains.length, "iBGP 域 ID 重复");
  assertValidation(new Set(ospfDomains.map((item) => item.id)).size === ospfDomains.length, "OSPF 域 ID 重复");
  assertValidation(new Set(ospfDomains.map((item) => item.name)).size === ospfDomains.length, "OSPF 域名称重复");
  const adjacencyOwner = new Map<string, string>();
  for (const domain of ibgpDomains) {
    for (const adjacency of domain.adjacencies) {
      assertValidation(!adjacencyOwner.has(adjacency.id), "跨 iBGP 域的邻接 ID 重复");
      adjacencyOwner.set(adjacency.id, domain.id);
    }
  }

  const nodeMap = new Map(nodes.map((item) => [item.id, item]));
  const birdExtensions = list(input, "birdExtensions").map(normalizeBirdExtension);
  const extensionNodes = new Set<string>();
  for (const extension of birdExtensions) {
    assertValidation(nodeMap.has(extension.nodeId), "原生 BIRD 配置引用了不存在的节点");
    assertValidation(!extensionNodes.has(extension.nodeId), "同一节点不能重复声明原生 BIRD 配置");
    assertValidation(hasBirdExtension(extension), "空的原生配置应移除");
    extensionNodes.add(extension.nodeId);
  }
  // Direct/Kernel are explicit resources. Legacy node-level protocol options
  // remain readable for compatibility, but must not implicitly create resources
  // during inventory migration or config rendering.
  assertValidation(new Set(directProtocols.map((item) => item.id)).size === directProtocols.length, "Direct 资源 ID 重复");
  assertValidation(new Set(kernelProtocols.map((item) => item.id)).size === kernelProtocols.length, "Kernel 资源 ID 重复");
  for (const resource of directProtocols) assertValidation(nodeMap.has(resource.nodeId), `Direct 资源 ${resource.name} 引用了不存在的节点`);
  for (const resource of kernelProtocols) for (const nodeId of resource.nodeIds ?? []) assertValidation(nodeMap.has(nodeId), `Kernel 资源 ${resource.name} 引用了不存在的节点`);
  for (const resource of pipeProtocols) for (const nodeId of resource.nodeIds ?? []) assertValidation(nodeMap.has(nodeId), `Pipe 资源 ${resource.name} 引用了不存在的节点`);
  const peerMap = new Map(peers.map((item) => [item.id, item]));
  const bindings = policyBindings({ functions, defines, filters });
  const { defineMap } = bindings;
  const allNodeIds = [...nodeMap.keys()];
  for (const resource of kernelProtocols) {
    const scope = { nodeIds: resource.nodeIds ?? allNodeIds };
    const imports = resource.importPolicies ? Object.values(resource.importPolicies) : [resource.importPolicy];
    const exports = resource.exportPolicies
      ? Object.values(resource.exportPolicies).flatMap((entry) => entry.mode === "visual" ? [entry.policy] : [])
      : [resource.exportPolicy];
    for (const policy of [...imports, ...exports]) {
      assertPolicySelection(policy, bindings, scope, (kind) => `Kernel 资源 ${resource.name} 引用了不可用的 ${kind}`);
    }
  }
  for (const resource of [...pipeProtocols, ...staticProtocols]) {
    const policies = "peerTable" in resource ? [resource.importPolicy, resource.exportPolicy] : [resource.importPolicy];
    for (const policy of policies) {
      if (policy) assertPolicySelection(policy, bindings, resource, (kind) => `协议 ${resource.name} 引用了不可用的 ${kind}`);
    }
  }
  const ospfLayout = inventoryLayout(input.ospfLayout, new Set(nodes.map((node) => node.id)), ospfDomains);
  for (const domain of ospfDomains) {
    const nodeConfigIds = new Set(domain.nodeConfigs.map((item) => item.nodeId));
    const routerIdsByVersion = new Map<"ospfv2" | "ospfv3", Map<string, string>>([
      ["ospfv2", new Map()],
      ["ospfv3", new Map()],
    ]);
    for (const nodeId of ospfDomainNodeIds(domain)) assertValidation(nodeMap.has(nodeId), `OSPF 域 ${domain.name} 引用了不存在的节点`);
    for (const config of domain.nodeConfigs) {
      assertValidation(config.versions.length > 0, `OSPF 域 ${domain.name} 至少启用一个协议版本`);
      if (config.routerId !== null) assertValidation(net.isIP(config.routerId) === 4, `OSPF 域 ${domain.name} Router ID 必须是 IPv4 地址`);
      // A disabled node configuration is retained as an editable draft, but
      // it produces no BIRD protocol block. Ignore stale policy references
      // until the operator enables it again, at which point the full checks
      // below run before deployment.
      if (!config.enabled) continue;
      const effectiveRouterId = config.routerId ?? nodeMap.get(config.nodeId)?.routerId ?? null;
      for (const version of config.versions) {
        if (effectiveRouterId === null) continue;
        const owners = routerIdsByVersion.get(version)!;
        const previousNodeId = owners.get(effectiveRouterId);
        assertValidation(!previousNodeId || previousNodeId === config.nodeId, `OSPF 域 ${domain.name} 的 ${version} Router ID ${effectiveRouterId} 被节点 ${previousNodeId} 和 ${config.nodeId} 重复使用`);
        owners.set(effectiveRouterId, config.nodeId);
      }
      for (const family of ["ospfv2", "ospfv3"] as const) {
        const expectedType = family === "ospfv2" ? "cidr4" : "cidr6";
        const defineId = config.exportDefineIds[family];
        const define = defineId === null ? null : defineMap.get(defineId);
        const exportPolicy = config.exportPolicies[family];
        const usesCidrDefine = exportPolicy.mode !== "custom" && exportPolicy.formAction === "cidr";
        assertValidation(!usesCidrDefine || defineId !== null, `OSPF 域 ${domain.name} 的 ${family} 导出 CIDR 策略必须选择 Define`);
        assertValidation(!usesCidrDefine || (define?.type === expectedType && define.enabled && resourceAppliesToNode(define, config.nodeId)), `OSPF 域 ${domain.name} 的 ${family} 导出 Define 不可用`);
        for (const policy of [config.importPolicies[family], config.exportPolicies[family]]) {
          if (policy.mode === "custom") {
            assertValidation(policy.filterId !== null || policy.inlineFilterSource !== null, `OSPF 域 ${domain.name} 的 ${family} 自定义策略必须配置 Filter`);
          }
          assertPolicySelection(policy, bindings, config, (kind) => `OSPF 域 ${domain.name} 引用了不可用的 ${kind}`);
        }
      }
    }
    for (const link of domain.links) {
      assertValidation(nodeConfigIds.has(link.fromNodeId) && nodeConfigIds.has(link.toNodeId), `OSPF 域 ${domain.name} 链路两端必须配置节点`);
    }
    // normalizeOspfDomain removes stale layout entries before validation.
  }
  for (const domain of ibgpDomains) {
    for (const member of domain.members) assertValidation(nodeMap.has(member.nodeId), `iBGP 域 ${domain.name} 引用了不存在的节点`);
    const memberIds = new Set(domain.members.map((member) => member.nodeId));
    for (const adjacency of domain.adjacencies) {
      assertValidation(memberIds.has(adjacency.leftNodeId) && memberIds.has(adjacency.rightNodeId), `iBGP 域 ${domain.name} 的邻接节点不属于域成员`);
      const left = sessionById.get(adjacency.leftSessionId);
      const right = sessionById.get(adjacency.rightSessionId);
      assertValidation(left?.sessionType === "ibgp" && right?.sessionType === "ibgp", `iBGP 域 ${domain.name} 的邻接必须引用 iBGP 会话`);
      assertValidation(left?.managedBy?.domainId === domain.id && right?.managedBy?.domainId === domain.id, `iBGP 域 ${domain.name} 的会话托管关系不一致`);
      assertValidation(left?.managedBy?.adjacencyId === adjacency.id && right?.managedBy?.adjacencyId === adjacency.id, `iBGP 域 ${domain.name} 的邻接托管关系不一致`);
      assertValidation(left?.nodeId === adjacency.leftNodeId && right?.nodeId === adjacency.rightNodeId, `iBGP 域 ${domain.name} 的双向会话节点不一致`);
    }
  }
  for (const resource of [...peers, ...sessions]) {
    if (!resource.managedBy) continue;
    assertValidation(adjacencyOwner.get(resource.managedBy.adjacencyId) === resource.managedBy.domainId, "存在失去 iBGP 域归属的托管会话资源");
  }
  staticProtocols = staticProtocols.map((resource) => {
    assertValidation(nodeMap.has(resource.nodeId), `Static 资源 ${resource.name} 引用了不存在的节点`);
    const exactPrefixes = resolveStaticDefine(resource, defineMap)?.entries.filter(isExactPrefix) ?? [];
    return bindStaticPrefixes(resource, exactPrefixes);
  });

  for (const peer of peers) {
    assertValidation(nodeMap.has(peer.nodeId), `Peer ${peer.name} 引用了不存在的节点`);
  }
  for (const resource of defines) {
    assertValidation(scopedNodeIds(resource)?.every((nodeId) => nodeMap.has(nodeId)) ?? true, `Define ${resource.name} 引用了不存在的节点`);
  }
  for (const resource of functions) {
    assertValidation(scopedNodeIds(resource)?.every((nodeId) => nodeMap.has(nodeId)) ?? true, `策略 ${resource.name} 引用了不存在的节点`);
  }
  for (const resource of filters) {
    assertValidation(scopedNodeIds(resource)?.every((nodeId) => nodeMap.has(nodeId)) ?? true, `策略 ${resource.name} 引用了不存在的节点`);
  }
  for (const resource of rpki) {
    assertValidation(scopedNodeIds(resource)?.every((nodeId) => nodeMap.has(nodeId)) ?? true, `RPKI 资源 ${resource.name} 引用了不存在的节点`);
  }
  for (const resource of sourcePolicies) {
    assertValidation(scopedNodeIds(resource)?.every((nodeId) => nodeMap.has(nodeId)) ?? true, `源地址出口映射 ${resource.label} 引用了不存在的节点`);
    for (const defineId of resource.internalDefineIds) {
      const define = defineMap.get(defineId);
      assertValidation(define?.type === "cidr4" && define.enabled, `源地址出口映射 ${resource.label} 引用了不可用的 IPv4 CIDR Define`);
    }
  }
  for (const session of sessions) {
    const node = nodeMap.get(session.nodeId);
    assertValidation(node, `会话 ${session.protocolName} 引用了不存在的节点`);
    resolveSession(node, session, peerMap, bindings);
  }
  const inventory: Inventory = {
    version: 31,
    ...(birdExtensions.length && { birdExtensions }),
    nodes,
    peers,
    defines,
    functions,
    filters,
    rpki,
    staticProtocols,
    directProtocols,
    kernelProtocols,
    pipeProtocols,
    sourcePolicies,
    sessions,
    ibgpDomains,
    ospfDomains,
    ospfLayout,
  };
  validateNodeResources(inventory);
  if (!options.allowInvalidResourceDependencies) validateResourceDependencyGraph(inventory);
  assertExplicitProtocolResources(input, inventory);
  return inventory;
}
