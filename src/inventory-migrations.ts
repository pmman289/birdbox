import { createHash } from "node:crypto";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import { makeStaticProtocolName } from "./bird-identifiers.js";
import { validateInventory } from "./bird-inventory.js";
import { fail, type UnknownRecord } from "./errors.js";
import { assertExplicitProtocolResources } from "./inventory-safety.js";

export const CURRENT_INVENTORY_VERSION: Inventory["version"] = 31;
const fields: ReadonlySet<string> = new Set([
  "version", "nodes", "peers", "defines", "functions", "filters", "rpki",
  "staticProtocols", "directProtocols", "kernelProtocols", "pipeProtocols",
  "birdExtensions", "sourcePolicies", "sessions", "ibgpDomains", "ospfDomains", "ospfLayout", "prefixLists",
]);

function invalid(detail: string): never {
  fail(409, `库存格式不兼容，已保留原记录。${detail}`, "INVENTORY_FORMAT_INVALID");
}

function requiredRecord(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`${label}必须是对象`);
  return value as UnknownRecord;
}

function records(value: unknown, label: string): UnknownRecord[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(`${label}必须是数组`);
  return value.map(item => requiredRecord(item, `${label}条目`));
}

export function inventoryVersion(value: unknown): number {
  const input = requiredRecord(value, "库存数据");
  // The original JSON exporter also produced unversioned inventories.
  const raw = Object.hasOwn(input, "version") ? input.version : 1;
  const version = typeof raw === "string" && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) invalid("版本号无效");
  if (version > CURRENT_INVENTORY_VERSION) {
    fail(409, `库存版本 ${version} 高于当前 Birdbox 支持的版本 ${CURRENT_INVENTORY_VERSION}，拒绝降级写入`, "INVENTORY_VERSION_TOO_NEW");
  }
  if (!Array.isArray(input.nodes)) invalid("库存缺少节点数组");
  for (const key of Object.keys(input)) {
    if (!fields.has(key)) invalid("包含当前版本无法识别的顶层字段");
    if (key !== "version" && key !== "ospfLayout" && !Array.isArray(input[key])) invalid(`${key}必须是数组`);
  }
  if (version >= 11 && Array.isArray(input.prefixLists) && input.prefixLists.length) invalid("前缀列表与库存版本不匹配");
  return version;
}

/** Separate state record in the same transaction. It is never returned by the UI. */
export function migrationArchiveKey(key: string, revision: number): string {
  const name = `${key}_before_v${CURRENT_INVENTORY_VERSION}_r${revision}`;
  return name.length <= 64 ? name : "archive_" + createHash("sha256").update(name.toLowerCase()).digest("hex").slice(0, 48);
}

export function safeLegacyId(prefix: string, value: unknown): string {
  const normalized = String(value ?? "item").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40);
  return `${prefix}_${normalized || "item"}`;
}

export function safeLegacySymbol(value: unknown): string {
  const normalized = String(value ?? "PREFIXES").toUpperCase().replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+/, "").slice(0, 48);
  return `PL_${normalized || "PREFIXES"}`;
}

function unusedId(base: string, used: Set<unknown>): string {
  let id = base;
  for (let suffix = 2; used.has(id); suffix++) id = `${base}_${suffix}`;
  used.add(id);
  return id;
}

function ordered(resources: unknown): UnknownRecord[] {
  return records(resources, "策略资源")
    .map(({ order, ...resource }, index) => ({ resource, order: Number(order ?? index) }))
    .sort((a, b) => a.order - b.order)
    .map(({ resource }) => resource);
}

/** v11 replaced node-level prefixes with references to ordered Defines. */
function convertPrefixLists(input: UnknownRecord, nodes: Map<unknown, UnknownRecord>): UnknownRecord {
  const prefixes: UnknownRecord[] = records(input.prefixLists, "历史 Prefix List").map(item => ({
    ...item, symbol: item.symbol ?? safeLegacySymbol(item.id ?? item.name),
  }));
  const expressions = ordered(input.defines);
  const ids = new Set([...prefixes, ...expressions].map(item => item.id));
  const sessions = records(input.sessions, "历史会话").map(session => {
    const node = nodes.get(session.nodeId);
    let exportDefineId = session.prefixListId;
    if (!Object.hasOwn(session, "prefixListId")) {
      exportDefineId = unusedId(safeLegacyId("prefix", session.id ?? session.protocolName), ids);
      prefixes.push({
        id: exportDefineId, nodeId: session.nodeId, name: `${session.protocolName} CIDRs`,
        symbol: safeLegacySymbol(session.protocolName), entries: [session.advertisePrefix],
      });
    }
    return {
      ...session, exportDefineId,
      localAddress: session.localAddress ?? node?.address,
      localAsn: session.localAsn ?? node?.asn,
      routeAction: Object.hasOwn(session, "routeAction") ? session.routeAction : "blackhole",
    };
  });
  const defines = [
    ...prefixes.map(item => ({
      id: item.id, nodeId: item.nodeId ?? null, label: item.name, name: item.symbol,
      type: "cidr4", entrySource: { kind: "manual" }, entries: item.entries, enabled: item.enabled !== false,
    })),
    ...expressions.map(item => ({ ...item, label: item.label ?? item.name, type: "expression" })),
  ];
  return { ...input, defines, sessions };
}

/** v15 introduced explicit address-family channels, v19 moved each
 * channel's Static routes into an independent resource on the same node. */
function convertSessions(input: UnknownRecord, nodes: Map<unknown, UnknownRecord>, version: number) {
  const staticProtocols = records(input.staticProtocols, "Static 资源");
  const used = new Set(staticProtocols.map(item => item.id));
  const sessions = records(input.sessions, "会话").map(session => {
    const localPort = session.localPort ?? nodes.get(session.nodeId)?.listenPort ?? 179;
    const channels = session.channels === undefined ? undefined : requiredRecord(session.channels, "历史会话 Channels");
    for (const [key, channel] of Object.entries(channels ?? {})) {
      if (key !== "ipv4" && key !== "ipv6") invalid("历史会话地址族不合法");
      requiredRecord(channel, "历史会话 Channel");
    }
    if (version >= 19) return { ...session, localPort };

    const ipv4 = session.ipv4 === undefined ? {} : requiredRecord(session.ipv4, "历史会话 IPv4");
    const source: UnknownRecord = channels ?? {
      ipv4: {
        ...ipv4, enabled: true, exportDefineId: session.exportDefineId, routeAction: session.routeAction,
        importPolicy: session.importPolicy, exportPolicy: session.exportPolicy,
      },
      ipv6: { enabled: true },
    };
    for (const family of ["ipv4", "ipv6"] as const) {
      if (source[family] === undefined) continue;
      const channel = requiredRecord(source[family], "历史会话 Channel");
      const legacy = channel.static == null ? {
        action: channel.routeAction, defineId: channel.staticDefineId ?? channel.exportDefineId, raw: channel.staticRaw,
      } : requiredRecord(channel.static, "历史会话 Static");
      if (!legacy.action && !String(legacy.raw ?? "").trim()) continue;
      staticProtocols.push({
        id: unusedId(safeLegacyId("static", `${session.id}_${family}`), used),
        nodeId: session.nodeId,
        label: `${session.protocolName} ${family.toUpperCase()} Static`,
        name: makeStaticProtocolName(family, String(session.protocolName ?? "static")),
        family, defineId: legacy.action ? legacy.defineId ?? null : null,
        action: legacy.action ?? null, import: legacy.import ?? "all", export: legacy.export ?? "none",
        raw: legacy.raw ?? "", enabled: session.enabled !== false && channel.enabled !== false,
      });
    }
    return { ...session, localPort, channels: source };
  });
  return { sessions, staticProtocols };
}

function convertIbgpDomains(value: unknown, version: number): UnknownRecord[] {
  const domains = records(value, "iBGP 域");
  if (version >= 23) return domains;
  return domains.map(({ families, ...domain }) => ({
    ...domain,
    members: records(domain.members, "iBGP 域成员").map(({ address4, address6, ...member }) => ({
      ...member, address: member.address ?? address4 ?? address6,
    })),
  }));
}

/** Persisted Kernel resources with omitted policies historically inherited
 * the generic channel defaults. New resource creation uses different defaults. */
function convertKernelProtocols(value: unknown): UnknownRecord[] {
  return records(value, "Kernel 资源").map(resource => ({
    ...resource,
    importPolicy: resource.importPolicy ?? { mode: "form", steps: [], filterId: null, formAction: "all" },
    exportPolicy: resource.exportPolicy ?? { mode: "form", steps: [], filterId: null, formAction: "none" },
  }));
}

/** Pure upgrade shared by startup, legacy JSON import and journal decoding.
 * v24–31 scope, Pipe, Static and per-route additions use the same normalizers
 * as current writes. No network, mutation of source records or file writes. */
export function migrateInventory(value: unknown, allowInvalidResourceDependencies = true): Inventory {
  const version = inventoryVersion(value);
  const source = requiredRecord(value, "库存数据");
  const nodes = records(source.nodes, "节点");
  const byId = new Map(nodes.map(node => [node.id, node]));
  const input = version < 11 ? convertPrefixLists(source, byId) : source;
  const normalized = validateInventory({
    ...input, version: CURRENT_INVENTORY_VERSION,
    nodes: nodes.map(node => ({ ...node, igpAddress: node.igpAddress ?? null })),
    defines: ordered(input.defines).map(item => ({
      ...item, label: item.label ?? item.name, type: item.type === "cidr" ? "cidr4" : item.type ?? "expression",
      entrySource: item.entrySource ?? item.source ?? { kind: "manual" },
    })),
    functions: ordered(input.functions), filters: ordered(input.filters),
    ...convertSessions(input, byId, version),
    ibgpDomains: convertIbgpDomains(input.ibgpDomains, version),
    kernelProtocols: convertKernelProtocols(input.kernelProtocols),
  }, { allowInvalidResourceDependencies });
  assertExplicitProtocolResources(source, normalized);
  return normalized;
}
