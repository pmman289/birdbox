import type {
  AddressFamily, BgpSession, ChannelPolicy, CidrDefine, Inventory, ManagedNode, Peer, PolicyDefine, StaticProtocol,
} from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode, resourceScopeContains, type NodeScopedResource } from "../packages/contracts/src/resource-scope.js";
import {
  assertValidation, channelRequiresExtendedNextHop, ipFamily, isLinkLocalIPv6, sameEndpointAddress, splitScopedIPAddress,
} from "./bird-normalize-common.js";
import { FAMILIES } from "./bird-routing-tables.js";

export function policyBindings({ defines, filters, functions }: Pick<Inventory, "defines" | "filters" | "functions">) {
  return {
    defineMap: new Map(defines.map((item) => [item.id, item])),
    functionMap: new Map(functions.map((item) => [item.id, item])),
    filterMap: new Map(filters.map((item) => [item.id, item])),
  };
}

export type PolicyBindings = ReturnType<typeof policyBindings>;

/** Structural checks common to BGP, OSPF, Static, Pipe and Kernel. */
export function assertPolicySelection(
  policy: ChannelPolicy,
  bindings: PolicyBindings,
  scope: NodeScopedResource,
  describe: (kind: "Function" | "Filter") => string,
): void {
  // OSPF keeps inactive mode selections so the editor can switch back.
  if (policy.mode === "combined") {
    for (const step of policy.steps) {
      if (step.type !== "function") continue;
      const fn = bindings.functionMap.get(step.functionId);
      if (!fn?.enabled || !fn.callable || !resourceScopeContains(fn, scope)) assertValidation(false, describe("Function"));
    }
  } else if (policy.mode === "custom" && policy.filterId !== null) {
    const filter = bindings.filterMap.get(policy.filterId);
    if (!filter?.enabled || !resourceScopeContains(filter, scope)) assertValidation(false, describe("Filter"));
  }
}

export function resolveStaticDefine(
  resource: StaticProtocol, defineMap: ReadonlyMap<string, PolicyDefine>,
): CidrDefine | null {
  if (resource.defineId === null) return null;
  const define = defineMap.get(resource.defineId);
  assertValidation(
    define?.type === (resource.family === "ipv4" ? "cidr4" : "cidr6")
    && define.enabled && resourceAppliesToNode(define, resource.nodeId),
    `Static 资源 ${resource.name} 的 CIDR Define 对所选节点或地址族不可用`,
  );
  return define;
}

/** Inventory admission and standalone previews must resolve exactly the same
 * endpoint and policy selections, including IPv6 link-local interface scopes. */
export function resolveSession(
  node: ManagedNode, session: BgpSession, peerMap: ReadonlyMap<string, Peer>, bindings: PolicyBindings,
) {
  const { defineMap } = bindings;
  const peer = peerMap.get(session.peerId);
  assertValidation(session.nodeId === node.id, `会话 ${session.protocolName} 不属于节点 ${node.name}`);
  assertValidation(peer && peer.nodeId === node.id, `会话 ${session.protocolName} 的 Peer 不属于所选节点`);
  assertValidation(
    session.sessionType === "ibgp" ? session.localAsn === peer.asn : session.localAsn !== peer.asn,
    session.sessionType === "ibgp"
      ? `iBGP 会话 ${session.protocolName} 的两端 ASN 必须相同`
      : `eBGP 会话 ${session.protocolName} 的两端 ASN 必须不同`,
  );
  assertValidation(session.sessionType === "ibgp" || (!session.bgp.rrClient && session.bgp.rrClusterId === null), `eBGP 会话 ${session.protocolName} 不能配置 Route Reflector 参数`);
  assertValidation(session.localAddress === null || !sameEndpointAddress(session.localAddress, peer.address), `会话 ${session.protocolName} 的两端地址不能相同`);
  assertValidation(session.localAddress === null || ipFamily(session.localAddress) === ipFamily(peer.address), `会话 ${session.protocolName} 的本地与 Peer 地址必须属于同一地址族`);
  const localScope = session.localAddress === null ? null : splitScopedIPAddress(session.localAddress).zone;
  const peerScope = splitScopedIPAddress(peer.address).zone;
  if ((session.localAddress !== null && isLinkLocalIPv6(session.localAddress)) || isLinkLocalIPv6(peer.address)) {
    assertValidation(session.bgp.connectionMode === "direct", `会话 ${session.protocolName} 的 IPv6 Link-local 地址只能用于 Direct 会话`);
    assertValidation(session.bgp.interface !== null || localScope !== null || peerScope !== null, `会话 ${session.protocolName} 的 IPv6 Link-local 地址必须指定接口`);
    assertValidation(localScope === null || peerScope === null || localScope === peerScope, `会话 ${session.protocolName} 的 IPv6 Scope 接口必须一致`);
    assertValidation(session.bgp.interface === null || localScope === null || session.bgp.interface === localScope, `会话 ${session.protocolName} 的 Local Scope 与 Interface 不一致`);
    assertValidation(session.bgp.interface === null || peerScope === null || session.bgp.interface === peerScope, `会话 ${session.protocolName} 的 Peer Scope 与 Interface 不一致`);
  }
  const exportDefines: Record<AddressFamily, CidrDefine | null> = { ipv4: null, ipv6: null };
  for (const family of FAMILIES) {
    const channel = session.channels[family];
    assertValidation(
      !channel.enabled || !channelRequiresExtendedNextHop(peer.address, family) || session.bgp.capabilities !== "off",
      `会话 ${session.protocolName} 的 IPv4 Channel 通过 IPv6 邻居传输时不能关闭 BGP Capabilities`,
    );
    const expectedDefineType = family === "ipv4" ? "cidr4" : "cidr6";
    const exportDefine = channel.exportDefineId === null ? null : defineMap.get(channel.exportDefineId);
    assertValidation(
      channel.exportDefineId === null || (
        exportDefine?.type === expectedDefineType
        && exportDefine.enabled
        && resourceAppliesToNode(exportDefine, node.id)
      ),
      `会话 ${session.protocolName} 的 ${family.toUpperCase()} 导出 CIDR Define 对所选节点不可用`,
    );
    exportDefines[family] = exportDefine?.type === expectedDefineType ? exportDefine : null;
    for (const [label, policy] of [["导入", channel.importPolicy], ["导出", channel.exportPolicy]] as const) {
      assertPolicySelection(policy, bindings, session, (kind) =>
        `会话 ${session.protocolName} 的 ${family.toUpperCase()} ${label} ${kind} 不可用`,
      );
    }
  }
  return { session, peer, exportDefines };
}
