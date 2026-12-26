import net from "node:net";
import { isDeepStrictEqual } from "node:util";
import type {
  OspfArea, OspfAreaOptions, OspfDomain, OspfInterfaceOptions, OspfLinkEndpoint, OspfNodeConfig, OspfVersion, OspfVirtualLink,
} from "../packages/contracts/src/inventory.js";
import { assertValidation } from "./bird-normalize-common.js";
import { record as requireRecord, type UnknownRecord as RecordValue } from "./errors.js";

export function ospfRecord(value: unknown, label: string): RecordValue {
  return requireRecord(value, `${label}必须是对象`);
}

function areaSettings(area: RecordValue | OspfArea) {
  return { type: area.type, options: area.options, prefixes: area.prefixes };
}

// The structured editor supplies a mixed prefix list. Preserve metadata from
// each matching legacy row, including hidden networks and external tags.
function structuredAreaOptions(area: RecordValue): OspfAreaOptions {
  const options = area.options && typeof area.options === "object" && !Array.isArray(area.options)
    ? ospfRecord(area.options, "OSPF Area options") : {};
  assertValidation(area.prefixes === undefined || Array.isArray(area.prefixes), "OSPF Area 前缀必须是数组");
  const prefixes = (area.prefixes ?? []).map((raw, index) => {
    const value = ospfRecord(raw, `OSPF Area 前缀 ${index + 1}`);
    assertValidation(value.kind === "network" || value.kind === "external" || value.kind === "stubnet", "OSPF Area 前缀类型无效");
    assertValidation(typeof value.prefix === "string" && value.prefix.trim(), "OSPF Area 前缀不能为空");
    return value;
  });
  function prefixList(kind: string, key: string) {
    const original = new Map<unknown, RecordValue>();
    if (Array.isArray(options[key])) {
      for (const entry of options[key]) {
        if (!entry || typeof entry !== "object" || original.has(entry.prefix)) continue;
        original.set(entry.prefix, entry);
      }
    }
    if (area.prefixes === undefined) return [...original.values()];
    return prefixes.filter(item => item.kind === kind).map(item => ({
      ...original.get(item.prefix), ...item, prefix: String(item.prefix ?? "").trim(),
    }));
  }
  return {
    ...options,
    stub: area.type === "stub",
    nssa: area.type === "nssa",
    networks: prefixList("network", "networks"),
    external: prefixList("external", "external"),
    stubnets: prefixList("stubnet", "stubnets"),
  } as OspfAreaOptions;
}

/**
 * Accept the topology-first OSPF shape at the service boundary. The renderer
 * still consumes the compact nodeConfigs/links shape, so this adapter keeps
 * both API generations deterministic while domains are assembled in the UI.
 */
export function adaptStructuredDomain(input: RecordValue, previousConfigs: OspfNodeConfig[]): RecordValue {
  const rawMembers = Array.isArray(input.members) ? input.members : [];
  const rawAreas = Array.isArray(input.areas) ? input.areas : [];
  // API responses carry the original node records alongside the topology
  // projection. An unchanged Area must retain its node-specific legacy values.
  const previousById = new Map(previousConfigs.map(config => [config.nodeId, config]));
  const previousAreas = toOspfDomainModel({ id: "", name: "", nodeConfigs: previousConfigs, links: [], layout: {} }).areas ?? [];
  const previousByArea = new Map(previousAreas.map(area => [area.area, area]));
  // A compact link contributes an Area to the editor even if no node has
  // explicit options. The flat projection keeps the original Area name.
  // Treat its unchanged, empty settings as inferred, never domain-wide.
  const linkedAreas = new Set((Array.isArray(input.links) ? input.links : []).map(link => link?.area));
  const areaById = new Map<string, string>();
  const areaNames = new Set<string>();
  const memberIds = new Set(rawMembers.map((raw, index) =>
    String(ospfRecord(raw, `OSPF 成员 ${index + 1}`).nodeId ?? "").trim()));
  const memberVirtualLinks = new Map<string, OspfVirtualLink[]>();
  const preparedAreas = rawAreas.map((raw, index) => {
    const area = ospfRecord(raw, `OSPF Area ${index + 1}`);
    const id = String(area.id ?? `area_${index + 1}`).trim();
    assertValidation(id.length > 0, `OSPF Area ${index + 1} ID 不能为空`);
    assertValidation(!areaById.has(id), `OSPF Area ID ${id} 重复`);
    const type = area.type ?? "normal";
    assertValidation(type === "normal" || type === "stub" || type === "nssa", `OSPF Area ${index + 1} 类型无效`);
    const areaName = String(area.area ?? "").trim();
    assertValidation(!areaNames.has(areaName), `OSPF Area ${areaName} 重复`);
    areaNames.add(areaName);
    areaById.set(id, areaName);
    assertValidation(net.isIP(areaName) === 4, `OSPF Area ${areaName} 必须是 IPv4 Area ID`);
    assertValidation(area.virtualLinks == null || Array.isArray(area.virtualLinks), "OSPF 虚链路必须是数组");
    for (const rawLink of area.virtualLinks ?? []) {
      const link = ospfRecord(rawLink, "OSPF 虚链路");
      const nodeId = String(link.nodeId ?? "").trim();
      assertValidation(memberIds.has(nodeId), "OSPF 虚链路必须属于域成员");
      assertValidation(link.area == null || String(link.area).trim() === areaName, "OSPF 虚链路与所属 Area 不一致");
      const list = memberVirtualLinks.get(nodeId) ?? [];
      list.push({ ...link, id: String(link.id ?? "").trim(), area: String(link.area ?? areaName).trim(), nodeId } as OspfVirtualLink);
      memberVirtualLinks.set(nodeId, list);
    }
    const previous = previousByArea.get(areaName);
    const unchanged = previous
      ? isDeepStrictEqual(areaSettings(area), areaSettings(previous))
      : linkedAreas.has(areaName) && isDeepStrictEqual(areaSettings(area), { type: "normal", options: {}, prefixes: [] });
    return { areaName, unchanged, options: structuredAreaOptions(area), model: { ...area, id, area: areaName, type } };
  });
  const nodeConfigs = rawMembers.map((raw, index) => {
    const member = ospfRecord(raw, `OSPF 成员 ${index + 1}`);
    const nodeId = String(member.nodeId ?? "").trim();
    const previousConfig = previousById.get(nodeId);
    const policies = member.policies && typeof member.policies === "object" && !Array.isArray(member.policies)
      ? ospfRecord(member.policies, `OSPF 成员 ${index + 1} 策略`)
      : {};
    const channel = (version: OspfVersion, direction: "import" | "export"): unknown => {
      const versionPolicy = policies[version];
      if (!versionPolicy || typeof versionPolicy !== "object" || Array.isArray(versionPolicy)) return undefined;
      return (versionPolicy as RecordValue)[direction];
    };
    const define = (version: OspfVersion): unknown => {
      const versionPolicy = policies[version];
      return versionPolicy && typeof versionPolicy === "object" && !Array.isArray(versionPolicy)
        ? (versionPolicy as RecordValue).exportDefineId
        : undefined;
    };
    const areaOptions: Record<string, OspfAreaOptions> = {};
    for (const { areaName, unchanged, options } of preparedAreas) {
      const selected = previousConfig && unchanged ? previousConfig.areaOptions?.[areaName] : options;
      // nodeConfig normalizes each member into independent objects afterwards.
      if (selected) areaOptions[areaName] = selected;
    }
    return {
      nodeId,
      enabled: member.enabled !== false,
      versions: member.versions,
      routerId: member.routerId,
      bfd: member.bfd === true,
      gracefulRestart: member.gracefulRestart === true,
      redistributeStatic: member.redistributeStatic === true,
      protocolOptions: member.protocolOptions,
      importPolicies: { ospfv2: channel("ospfv2", "import"), ospfv3: channel("ospfv3", "import") },
      exportPolicies: { ospfv2: channel("ospfv2", "export"), ospfv3: channel("ospfv3", "export") },
      exportDefineIds: { ospfv2: define("ospfv2"), ospfv3: define("ospfv3") },
      areaOptions,
      virtualLinks: memberVirtualLinks.get(nodeId) ?? [],
    };
  });
  const links = (Array.isArray(input.links) ? input.links : []).map((raw, index) => {
    const link = ospfRecord(raw, `OSPF 链路 ${index + 1}`);
    const endpoints = Array.isArray(link.endpoints) ? link.endpoints : [];
    assertValidation(endpoints.length === 2, `OSPF 链路 ${index + 1} 必须配置两个端点`);
    const first = ospfRecord(endpoints[0], `OSPF 链路 ${index + 1} 本端`);
    const second = ospfRecord(endpoints[1], `OSPF 链路 ${index + 1} 对端`);
    const areaId = String(link.areaId ?? "").trim();
    const area = areaById.get(areaId);
    assertValidation(area !== undefined, `OSPF 链路 ${index + 1} 引用了不存在的 Area`);
    const endpointValue = (endpoint: RecordValue): OspfLinkEndpoint => ({
      nodeId: String(endpoint.nodeId ?? "").trim(),
      interfaceName: String(endpoint.interfaceName ?? "").trim(),
      interfaceSource: endpoint.interfaceSource === "discovered" ? "discovered" : "manual",
      options: endpoint.options && typeof endpoint.options === "object" && !Array.isArray(endpoint.options) ? endpoint.options as OspfInterfaceOptions : {},
    });
    const left = endpointValue(first); const right = endpointValue(second);
    return {
      ...link,
      area,
      fromNodeId: left.nodeId,
      toNodeId: right.nodeId,
      localInterface: left.interfaceName,
      remoteInterface: right.interfaceName,
      localOptions: left.options,
      remoteOptions: right.options,
      localInterfaceSource: left.interfaceSource,
      remoteInterfaceSource: right.interfaceSource,
      endpoints: [left, right],
    };
  });
  return { ...input, nodeConfigs, links, areas: preparedAreas.map(({ model }) => model) };
}

/** Project the renderer-friendly record into the topology-first API shape. */
export function toOspfDomainModel(domain: OspfDomain): OspfDomain {
  const suppliedAreas = domain.areas ?? [];
  const suppliedByArea = new Map<string, OspfArea>();
  const optionsByArea = new Map<string, OspfAreaOptions>();
  const virtualByArea = new Map<string, OspfVirtualLink[]>();
  for (const supplied of suppliedAreas) {
    if (!suppliedByArea.has(supplied.area)) suppliedByArea.set(supplied.area, supplied);
  }
  for (const config of domain.nodeConfigs) {
    for (const [area, options] of Object.entries(config.areaOptions ?? {})) {
      if (!optionsByArea.has(area)) optionsByArea.set(area, options);
    }
    for (const link of config.virtualLinks ?? []) {
      const entries = virtualByArea.get(link.area) ?? [];
      entries.push({ ...link, nodeId: config.nodeId });
      virtualByArea.set(link.area, entries);
    }
  }
  // Keep first-seen order stable for old DB records and config previews.
  const areaNames = [...new Set([
    ...domain.links.map(link => link.area), ...optionsByArea.keys(), ...virtualByArea.keys(), ...suppliedByArea.keys(),
  ])].filter(Boolean);
  const areas = areaNames.map(area => {
    const supplied = suppliedByArea.get(area);
    const source = supplied?.options ?? optionsByArea.get(area) ?? {};
    const prefixes = supplied?.prefixes ?? [
      ...(source.networks ?? []).map((item) => ({ ...item, kind: "network" as const })),
      ...(source.external ?? []).map((item) => ({ ...item, kind: "external" as const })),
      ...(source.stubnets ?? []).map((item) => ({ ...item, kind: "stubnet" as const })),
    ];
    return {
      id: supplied?.id ?? `area_${area.replace(/[^A-Za-z0-9]+/g, "_")}`,
      area,
      type: supplied?.type ?? (source.nssa ? "nssa" as const : source.stub ? "stub" as const : "normal" as const),
      options: { ...source },
      prefixes,
      virtualLinks: supplied?.virtualLinks?.length ? supplied.virtualLinks : virtualByArea.get(area) ?? [],
    };
  });
  const areaIds = new Map(areas.map((area) => [area.area, area.id]));
  const members = domain.nodeConfigs.map((config) => ({
    nodeId: config.nodeId,
    enabled: config.enabled,
    routerId: config.routerId,
    versions: config.versions,
    bfd: config.bfd,
    gracefulRestart: config.gracefulRestart,
    redistributeStatic: config.redistributeStatic,
    protocolOptions: config.protocolOptions ?? {},
    policies: {
      ospfv2: { import: config.importPolicies.ospfv2, export: config.exportPolicies.ospfv2, exportDefineId: config.exportDefineIds.ospfv2 },
      ospfv3: { import: config.importPolicies.ospfv3, export: config.exportPolicies.ospfv3, exportDefineId: config.exportDefineIds.ospfv3 },
    },
  }));
  const links = domain.links.map((link) => ({
    ...link,
    areaId: areaIds.get(link.area) ?? `area_${link.area.replace(/[^A-Za-z0-9]+/g, "_")}`,
    endpoints: [
      { nodeId: link.fromNodeId, interfaceName: link.localInterface, interfaceSource: link.localInterfaceSource ?? "manual" as const, options: link.localOptions ?? link.options ?? {} },
      { nodeId: link.toNodeId, interfaceName: link.remoteInterface, interfaceSource: link.remoteInterfaceSource ?? "manual" as const, options: link.remoteOptions ?? link.options ?? {} },
    ] as [OspfLinkEndpoint, OspfLinkEndpoint],
  }));
  return { ...domain, members, areas, links };
}
