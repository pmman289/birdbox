import { normalizeLayout } from "./topology-layout.js";
import { createHash } from "node:crypto";
import net from "node:net";
import { adaptStructuredDomain, ospfRecord as record, toOspfDomainModel } from "./ospf-model.js";
import type { OspfArea, OspfDomain, OspfInterfaceOptions, OspfLink, OspfVersion } from "../packages/contracts/src/inventory.js";
import { assertValidation, normalizeId, normalizeLabel } from "./bird-normalize-common.js";
import {
  interfaceOptions, nodeConfig, sharedInterfaceOptionsSignature, validateNeighborFamily, validatePasswordForVersion,
} from "./ospf-options.js";

export { toOspfDomainModel };

type RecordValue = Record<string, unknown>;

export function ospfLinkOptions(link: OspfLink, nodeId: string): OspfInterfaceOptions {
  return (link.fromNodeId === nodeId ? link.localOptions : link.remoteOptions) ?? link.options ?? { type: "ptp", checkLink: true, deadMode: "count", ttlSecurity: "off", neighbors: [] };
}

export function normalizeOspfDomain(inputValue: unknown): OspfDomain {
  const raw = record(inputValue, "OSPF 域参数不能为空");
  const structured = Array.isArray(raw.members) || Array.isArray(raw.areas);
  const input = structured ? adaptStructuredDomain(raw, Array.isArray(raw.nodeConfigs) ? raw.nodeConfigs.map(nodeConfig) : []) : raw;
  const nodeConfigs = (Array.isArray(input.nodeConfigs) ? input.nodeConfigs : []).map(nodeConfig);
  const configById = new Map(nodeConfigs.map(config => [config.nodeId, config]));
  assertValidation(configById.size === nodeConfigs.length, "OSPF 域节点配置不能重复");
  const links: OspfLink[] = (Array.isArray(input.links) ? input.links : []).map((value, index) => {
    const item = record(value, `OSPF 链路 ${index + 1}`);
    const cost = Number(item.cost ?? 10); const hello = Number(item.hello ?? 10); const dead = Number(item.dead ?? 40);
    assertValidation(Number.isInteger(cost) && cost >= 1 && cost <= 65535, `OSPF 链路 ${index + 1} Cost 无效`);
    assertValidation(Number.isInteger(hello) && hello >= 1 && hello <= 65535, `OSPF 链路 ${index + 1} Hello 无效`);
    assertValidation(Number.isInteger(dead) && dead >= hello && dead <= 65535, `OSPF 链路 ${index + 1} Dead 无效`);
    const auth = item.authentication == null || typeof item.authentication === "string"
      ? null : record(item.authentication, `OSPF 链路 ${index + 1} 认证`);
    const authentication = auth ? auth.method ?? auth.mode ?? auth.type : item.authentication ?? "none";
    assertValidation(authentication === "none" || authentication === "simple" || authentication === "md5"
      || authentication === "ipsec", `OSPF 链路 ${index + 1} 认证方式无效`);
    // Keep the legacy IPsec value readable so an older inventory can still
    // load and be edited. The renderer rejects it before deployment because
    // BIRD has no corresponding OSPF directive; this avoids silently
    // downgrading an existing authenticated link to cryptographic/none.
    const legacyOptions = item.options && typeof item.options === "object" && !Array.isArray(item.options) ? item.options : null;
    function endpoint(value: unknown, side: string) {
      const label = `OSPF 链路 ${index + 1} ${side}接口`;
      const specific = value == null ? legacyOptions : record(value, label);
      const defaults = auth ? { password: auth.password, passwordOptions: auth.passwordOptions } : {};
      return interfaceOptions({ ...defaults, ...specific }, label);
    }
    const localOptions = endpoint(item.localOptions, "本端");
    const remoteOptions = endpoint(item.remoteOptions, "对端");
    if (item.endpoints !== undefined) {
      assertValidation(Array.isArray(item.endpoints) && item.endpoints.length === 2,
        `OSPF 链路 ${index + 1} 必须配置两个端点`);
      for (const value of item.endpoints) record(value, `OSPF 链路 ${index + 1} 端点`);
    }
    const fromNodeId = normalizeId(item.fromNodeId ?? item.from, "OSPF 链路本端节点");
    const toNodeId = normalizeId(item.toNodeId ?? item.to, "OSPF 链路对端节点");
    const fromConfig = configById.get(fromNodeId);
    const toConfig = configById.get(toNodeId);
    assertValidation(fromConfig && toConfig, `OSPF 链路 ${index + 1} 的链路两端节点必须加入当前域`);
    if (fromConfig.enabled !== false && fromConfig.versions.includes("ospfv3") && fromConfig.protocolOptions?.rfc5838 !== false) {
      assertValidation(localOptions.instanceId == null || localOptions.instanceId <= 31, `OSPF 链路 ${index + 1} 本端 OSPFv3 Instance ID 必须在 0-31 范围内`);
    }
    if (toConfig.enabled !== false && toConfig.versions.includes("ospfv3") && toConfig.protocolOptions?.rfc5838 !== false) {
      assertValidation(remoteOptions.instanceId == null || remoteOptions.instanceId <= 31, `OSPF 链路 ${index + 1} 对端 OSPFv3 Instance ID 必须在 0-31 范围内`);
    }
    if (authentication !== "none") {
      if (fromConfig.enabled !== false) validatePasswordForVersion(localOptions.passwordOptions ?? {}, authentication, fromConfig.versions, `OSPF 链路 ${index + 1} 本端`);
      if (toConfig.enabled !== false) validatePasswordForVersion(remoteOptions.passwordOptions ?? {}, authentication, toConfig.versions, `OSPF 链路 ${index + 1} 对端`);
    }
    for (const [label, options] of [["本端", localOptions], ["对端", remoteOptions]] as const) {
      if (options.deadMode === "count") {
        assertValidation(dead % hello === 0 && dead / hello > 1, `OSPF 链路 ${index + 1} ${label} Dead 必须是 Hello 的整数倍且 Count 大于 1`);
      } else {
        assertValidation(dead > 1, `OSPF 链路 ${index + 1} ${label} Dead 必须大于 1`);
      }
    }
    if (authentication !== "none") {
      assertValidation(!fromConfig.enabled || Boolean(localOptions.password), `OSPF 链路 ${index + 1} 启用认证时必须配置本端密码`);
      assertValidation(!toConfig.enabled || Boolean(remoteOptions.password), `OSPF 链路 ${index + 1} 启用认证时必须配置对端密码`);
    }
    if (authentication === "simple" && ((fromConfig.enabled !== false && fromConfig.versions.includes("ospfv3")) || (toConfig.enabled !== false && toConfig.versions.includes("ospfv3")))) {
      assertValidation(false, `OSPF 链路 ${index + 1} 在 OSPFv3 中不能使用 Simple 认证`);
    }
    validateNeighborFamily(localOptions, fromConfig, `OSPF 链路 ${index + 1} 本端`);
    validateNeighborFamily(remoteOptions, toConfig, `OSPF 链路 ${index + 1} 对端`);
    return {
      id: normalizeId(item.id, `OSPF 链路 ${index + 1} ID`),
      fromNodeId,
      toNodeId,
      area: String(item.area ?? "0.0.0.0").trim(),
      localInterface: String(item.localInterface ?? "").trim(),
      remoteInterface: String(item.remoteInterface ?? "").trim(),
      cost, hello, dead, passive: item.passive === true || item.mode === "passive", authentication,
      options: localOptions,
      localOptions,
      remoteOptions,
      ...(item.areaId == null ? {} : { areaId: String(item.areaId).trim() }),
      ...(Array.isArray(item.endpoints) && item.endpoints.length === 2 ? { endpoints: ([
        { nodeId: String((item.endpoints[0] as RecordValue).nodeId ?? ""), interfaceName: String((item.endpoints[0] as RecordValue).interfaceName ?? ""), interfaceSource: (item.endpoints[0] as RecordValue).interfaceSource === "discovered" ? "discovered" as const : "manual" as const, options: localOptions },
        { nodeId: String((item.endpoints[1] as RecordValue).nodeId ?? ""), interfaceName: String((item.endpoints[1] as RecordValue).interfaceName ?? ""), interfaceSource: (item.endpoints[1] as RecordValue).interfaceSource === "discovered" ? "discovered" as const : "manual" as const, options: remoteOptions },
      ]) } : {}),
      ...(item.localInterfaceSource === "discovered" ? { localInterfaceSource: "discovered" as const } : item.localInterfaceSource === "manual" ? { localInterfaceSource: "manual" as const } : {}),
      ...(item.remoteInterfaceSource === "discovered" ? { remoteInterfaceSource: "discovered" as const } : item.remoteInterfaceSource === "manual" ? { remoteInterfaceSource: "manual" as const } : {}),
    };
  });
  const areasByNode = new Map<string, Set<string>>();
  for (const config of nodeConfigs) areasByNode.set(config.nodeId, new Set(Object.keys(config.areaOptions ?? {})));
  for (const link of links) {
    areasByNode.get(link.fromNodeId)?.add(link.area);
    areasByNode.get(link.toNodeId)?.add(link.area);
  }
  for (const config of nodeConfigs) {
    if (!config.virtualLinks?.length) continue;
    assertValidation(areasByNode.get(config.nodeId)?.has("0.0.0.0") === true, `OSPF 节点 ${config.nodeId} 配置虚链路时必须配置 Backbone Area 0.0.0.0`);
  }
  const layout = normalizeLayout(input.layout, configById, "ospf");
  assertValidation(new Set(links.map((item) => item.id)).size === links.length, "OSPF 链路 ID 重复");
  const pairCosts = new Map<string, number>();
  const usedInterfaces = new Map<string, OspfLink>();
  for (const link of links) {
    assertValidation(link.fromNodeId !== link.toNodeId, "OSPF 链路不能连接同一节点");
    assertValidation(link.localInterface && link.remoteInterface, "OSPF 链路必须配置两端接口");
    assertValidation(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(link.localInterface) && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(link.remoteInterface), `OSPF 链路 ${link.id} 接口名称无效`);
    assertValidation(net.isIP(link.area) === 4, `OSPF 链路 ${link.id} Area 必须是 IPv4 Area ID`);
    const pair = [link.fromNodeId, link.toNodeId].sort().join(":");
    const knownCost = pairCosts.get(pair); assertValidation(knownCost === undefined || knownCost === link.cost, `OSPF 节点对 ${pair} 的 Cost 必须一致`); pairCosts.set(pair, link.cost);
    const endpointEntries: Array<[string, OspfInterfaceOptions, OspfLink]> = [
      [`${link.fromNodeId}:${link.localInterface}`, link.localOptions ?? link.options ?? {}, link],
      [`${link.toNodeId}:${link.remoteInterface}`, link.remoteOptions ?? link.options ?? {}, link],
    ];
    for (const [key, currentOptions, current] of endpointEntries) {
      const previous = usedInterfaces.get(key);
      if (!previous) {
        usedInterfaces.set(key, { ...current, options: currentOptions });
        continue;
      }
      const previousOptions = previous.options ?? {};
      // A shared interface is valid for NBMA/PtMP where each neighbor is
      // represented inside one BIRD interface block. Other network types
      // would produce ambiguous per-interface parameters.
      assertValidation(
        (previousOptions.type === "nbma" || previousOptions.type === "ptmp") &&
        (currentOptions.type === "nbma" || currentOptions.type === "ptmp") &&
        previous.area === current.area && previous.cost === current.cost &&
        previous.hello === current.hello && previous.dead === current.dead &&
        previous.passive === current.passive && previous.authentication === current.authentication,
        `OSPF 接口 ${key} 只能在 NBMA/PtMP 同参数链路间复用`,
      );
      assertValidation(sharedInterfaceOptionsSignature(previousOptions) === sharedInterfaceOptionsSignature(currentOptions), `OSPF 接口 ${key} 的共享链路高级参数必须一致`);
    }
  }
  const normalized = { id: normalizeId(input.id, "OSPF 域 ID"), name: normalizeLabel(input.name, "OSPF 域名称"), nodeConfigs, links, layout };
  if (structured) {
    return toOspfDomainModel({ ...normalized, areas: Array.isArray(input.areas) ? input.areas as unknown as OspfArea[] : undefined });
  }
  return normalized;
}

export function ospfDomainNodeIds(domain: OspfDomain): string[] {
  return [...new Set([...domain.nodeConfigs.map((item) => item.nodeId), ...domain.links.flatMap((item) => [item.fromNodeId, item.toNodeId])])];
}

/**
 * Return whether an enabled node config would have at least one BIRD OSPF
 * area to render. BIRD rejects an OSPF protocol block with no areas, so this
 * predicate is shared by the renderer and inventory symbol validation.
 */
export function ospfNodeHasAreas(domain: OspfDomain, nodeId: string): boolean {
  const config = domain.nodeConfigs.find((item) => item.nodeId === nodeId);
  if (!config || !config.enabled) return false;
  return Object.keys(config.areaOptions ?? {}).length > 0
    || domain.links.some((link) => link.fromNodeId === nodeId || link.toNodeId === nodeId)
    || (config.virtualLinks?.length ?? 0) > 0;
}

export function ospfProtocolName(domain: OspfDomain, version: OspfVersion): string {
  const base = `birdbox_ospf_${domain.id}_${version}`.replace(/[^A-Za-z0-9_]/g, "_");
  if (base.length <= 60) return base;
  const suffix = `${version === "ospfv2" ? "v2" : "v3"}_${createHash("sha256").update(`${domain.id}:${version}`).digest("hex").slice(0, 8)}`;
  return `${base.slice(0, 60 - suffix.length - 1)}_${suffix}`;
}
