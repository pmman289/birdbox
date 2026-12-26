import type {
  AddressFamily,
  StaticProtocol,
  StaticRoute,
  StaticRouteAction,
  StaticRouteForwarding,
  StaticNextHop,
  StaticRouteFilter,
  StaticRouteFilterOperation,
} from "../packages/contracts/src/inventory.js";
import {
  assertValidation,
  reservedBirdName,
  normalizeEnum,
  normalizeId,
  normalizeIPAddress,
  normalizeLabel,
  normalizeOptionalInteger,
  splitScopedIPAddress,
  isLinkLocalIPv6,
} from "./bird-normalize-common.js";
import { isExactPrefix, normalizeBirdPrefixPattern } from "./bird-prefix.js";
import { normalizeChannelPolicy } from "./bird-session.js";
import { normalizeRoutingTableReference } from "./bird-routing-tables.js";
import { normalizeBirdBlockSource } from "./bird-source.js";

type UnknownRecord = Record<string, unknown>;
type SetAttribute = "preference" | "igp_metric" | "bgp_local_pref" | "bgp_med" | "bgp_origin";
type IntegerSetAttribute = Exclude<SetAttribute, "bgp_origin">;

interface IntegerAttributeDefinition {
  kind: "integer";
  minimum: number;
  maximum: number;
}

interface OriginAttributeDefinition {
  kind: "origin";
}

const STATIC_ROUTE_ACTIONS = new Set(["blackhole", "reject", "unreachable", "prohibit"]);
const STATIC_CHANNEL_POLICIES = new Set(["all", "none"] as const);
const STATIC_ROUTE_FILTER_OPERATION_TYPES = new Set(["set", "community", "prepend"] as const);
const STATIC_ROUTE_FILTER_ATTRIBUTES = new Map<SetAttribute, IntegerAttributeDefinition | OriginAttributeDefinition>([
  ["preference", { kind: "integer", minimum: 0, maximum: 4294967295 }],
  ["igp_metric", { kind: "integer", minimum: 0, maximum: 4294967295 }],
  ["bgp_local_pref", { kind: "integer", minimum: 0, maximum: 4294967295 }],
  ["bgp_med", { kind: "integer", minimum: 0, maximum: 4294967295 }],
  ["bgp_origin", { kind: "origin" }],
]);
const STATIC_ROUTE_FILTER_COMMUNITY_LISTS = new Set(["standard", "large"] as const);
const STATIC_ROUTE_FILTER_COMMUNITY_OPERATIONS = new Set(["add", "delete", "empty"] as const);
const STATIC_ROUTE_FILTER_ORIGINS = new Set(["igp", "egp", "incomplete"] as const);
const MAX_STATIC_ROUTE_FILTER_CUSTOM_LENGTH = 8 * 1024;
const MAX_STATIC_ROUTE_FILTER_TOTAL_LENGTH = 256 * 1024;
const MAX_STATIC_ROUTE_FILTER_OPERATIONS = 32;

function record(value: unknown, message: string): UnknownRecord {
  assertValidation(value && typeof value === "object" && !Array.isArray(value), message);
  return value as UnknownRecord;
}

function normalizeRequiredEnum<Value extends string>(value: unknown, allowed: ReadonlySet<Value>, label: string): Value {
  const normalized = String(value ?? "").trim().toLowerCase() as Value;
  assertValidation(allowed.has(normalized), `${label}不合法`);
  return normalized;
}

function normalizeStaticRouteAction(value: unknown, family: AddressFamily, label = "Static 路由动作"): StaticRouteAction {
  if (value && typeof value === "object") {
    const input = record(value, `${label}必须是对象`);
    const route = normalizeRoutes([{ ...input, id: "define_route", prefix: family === "ipv4" ? "0.0.0.0/0" : "::/0" }], family)[0]!;
    return { type: route.type, nextHops: route.nextHops, recursiveVia: route.recursiveVia, enabled: route.enabled };
  }
  const action = String(value ?? "").trim().toLowerCase();
  assertValidation(STATIC_ROUTE_ACTIONS.has(action) || /^via\s+\S+$/i.test(action), `${label}不合法`);
  if (!action.startsWith("via ")) return action;
  const address = normalizeIPAddress(action.slice(4).trim(), `${label} via 地址`, family === "ipv4" ? 4 : 6);
  return `via ${address}`;
}

const MAX_STATIC_OVERRIDES = 256;
const MAX_STATIC_ACTION_BYTES = 1024 * 1024;
const MAX_LINKED_PREFIXES = 100_000; // Same ceiling as an IRR-backed CIDR Define.

function actionSignature(action: StaticRouteAction | null): string | null {
  if (action === null || typeof action === "string") return action;
  return (action.enabled ? "" : "disabled ") + staticRouteAction(action);
}

function emptyFilter(filter: StaticRouteFilter): boolean {
  return !filter.operations.length && !filter.custom;
}

// Older inventories and editors expand defaults onto every prefix. Validate
// the whole projection, but apply the per-resource limits to actual overrides.
// Retain the historical short-list shape for clients that enumerate the maps.
function boundedOverrides<T>(
  values: Record<string, T>, fallback: (item: T) => boolean, limit: number, label: string,
): Record<string, T> {
  if (Object.keys(values).length <= MAX_STATIC_OVERRIDES && Buffer.byteLength(JSON.stringify(values)) <= limit) return values;
  const overrides = Object.entries(values).filter(([, value]) => !fallback(value));
  assertValidation(overrides.length <= MAX_STATIC_OVERRIDES, `${label}最多支持 256 个条目`);
  const sparse = Object.fromEntries(overrides);
  assertValidation(Buffer.byteLength(JSON.stringify(sparse)) <= limit,
    limit === MAX_STATIC_ACTION_BYTES ? "Static CIDR 转发配置不能超过 1 MiB" : "单个 Static 的 per-route 配置不能超过 256 KiB");
  return sparse;
}

function normalizeOverrides<T>(
  value: unknown, family: AddressFamily, label: string, limit: number,
  normalize: (item: unknown, prefix: string) => T, fallback: (item: T) => boolean,
  checkedActions?: Record<string, StaticRouteAction>,
): Record<string, T> {
  if (value == null) return {};
  const entries = Object.entries(record(value, `${label}必须是对象`));
  assertValidation(entries.length <= MAX_LINKED_PREFIXES, `${label}超过关联前缀上限`);
  const normalized: Record<string, T> = {};
  const seen = new Set<string>();
  let count = 0;
  for (const [prefixInput, item] of entries) {
    // An exact action key in this same resource was already parsed for this family.
    const prefix = checkedActions && Object.hasOwn(checkedActions, prefixInput)
      ? prefixInput
      : normalizeBirdPrefixPattern(prefixInput, family === "ipv4" ? 4 : 6);
    assertValidation(isExactPrefix(prefix), `Static CIDR 条目必须是完整 CIDR: ${prefixInput}`);
    assertValidation(!seen.has(prefix), `Static CIDR 条目重复: ${prefix}`);
    seen.add(prefix);
    const result = normalize(item, prefix);
    if (entries.length > MAX_STATIC_OVERRIDES && fallback(result)) continue;
    assertValidation(++count <= MAX_STATIC_OVERRIDES, `${label}最多支持 256 个条目`);
    normalized[prefix] = result;
  }
  return boundedOverrides(normalized, fallback, limit, label);
}

function matchesPrefixes(map: Record<string, unknown>, prefixes: string[]): boolean {
  const keys = Object.keys(map);
  return keys.length === prefixes.length && keys.every((key, index) => key === prefixes[index]);
}

export function bindStaticPrefixes(resource: StaticProtocol, exactPrefixes: string[]): StaticProtocol {
  // Both maps have already passed value and byte limits in normalizeStaticProtocol.
  // Rebuild them only when the linked Define changes their content or order.
  if (matchesPrefixes(resource.routeActions, exactPrefixes) && matchesPrefixes(resource.routeFilters, exactPrefixes)) {
    return resource;
  }
  const routeActions: Record<string, StaticRouteAction> = {};
  const routeFilters: Record<string, StaticRouteFilter> = {};
  const sparse = exactPrefixes.length > MAX_STATIC_OVERRIDES;
  const defaultAction = actionSignature(resource.action);
  const inherited = (action: StaticRouteAction) => actionSignature(action) === defaultAction;
  for (const prefix of exactPrefixes) {
    const action = resource.routeActions[prefix] ?? resource.action;
    assertValidation(action !== null, `Static 资源 ${resource.name} 未为 ${prefix} 设置标准动作`);
    if (!sparse || (action !== resource.action && !inherited(action))) routeActions[prefix] = action;
    const filter = resource.routeFilters[prefix];
    if (!sparse || (filter && !emptyFilter(filter))) routeFilters[prefix] = filter ?? { operations: [], custom: "" };
  }
  return {
    ...resource,
    routeActions: boundedOverrides(routeActions, inherited, MAX_STATIC_ACTION_BYTES, "Static CIDR 动作"),
    routeFilters: boundedOverrides(routeFilters, emptyFilter, MAX_STATIC_ROUTE_FILTER_TOTAL_LENGTH, "Static CIDR per-route 配置"),
  };
}

function normalizeStaticRouteFilterOperation(inputValue: unknown, prefix: string, index: number): StaticRouteFilterOperation {
  const label = `Static CIDR ${prefix} 快捷操作 ${index + 1}`;
  const input = record(inputValue, `${label}必须是对象`);
  const type = normalizeRequiredEnum(input.type, STATIC_ROUTE_FILTER_OPERATION_TYPES, `${label}类型`);
  if (type === "set") {
    const attribute = String(input.attribute ?? "").trim().toLowerCase() as SetAttribute;
    const definition = STATIC_ROUTE_FILTER_ATTRIBUTES.get(attribute);
    assertValidation(definition, `${label}属性不合法`);
    if (definition.kind === "origin") {
      return {
        type,
        attribute: "bgp_origin",
        value: normalizeRequiredEnum(input.value, STATIC_ROUTE_FILTER_ORIGINS, `${label}值`),
      };
    }
    const value = normalizeOptionalInteger(input.value, `${label}值`, definition.minimum, definition.maximum);
    assertValidation(value !== null, `${label}值不能为空`);
    return { type, attribute: attribute as IntegerSetAttribute, value };
  }
  if (type === "community") {
    const list = normalizeEnum(input.list, STATIC_ROUTE_FILTER_COMMUNITY_LISTS, "standard", `${label} Community 类型`);
    const operation = normalizeEnum(input.operation, STATIC_ROUTE_FILTER_COMMUNITY_OPERATIONS, "add", `${label} Community 动作`);
    if (operation === "empty") return { type, list, operation };
    assertValidation(Array.isArray(input.value), `${label} Community 值必须是数组`);
    const expectedLength = list === "large" ? 3 : 2;
    const maximum = list === "large" ? 4294967295 : 65535;
    assertValidation(input.value.length === expectedLength, `${label} Community 必须包含 ${expectedLength} 个整数`);
    const community = input.value.map((part, partIndex) => {
      const normalized = normalizeOptionalInteger(part, `${label} Community 第 ${partIndex + 1} 段`, 0, maximum);
      assertValidation(normalized !== null, `${label} Community 第 ${partIndex + 1} 段不能为空`);
      return normalized;
    });
    return { type, list, operation, value: community };
  }
  const asn = normalizeOptionalInteger(input.asn, `${label} ASN`, 1, 4294967295);
  const count = normalizeOptionalInteger(input.count, `${label}次数`, 1, 20);
  assertValidation(asn !== null, `${label} ASN 不能为空`);
  assertValidation(count !== null, `${label}次数不能为空`);
  return { type, asn, count };
}

function normalizeStaticRouteFilter(inputValue: unknown, prefix: string): StaticRouteFilter {
  if (inputValue === null || inputValue === undefined) return { operations: [], custom: "" };
  const input = record(inputValue, `Static CIDR ${prefix} per-route 配置必须是对象`);
  const operationsInput = input.operations ?? [];
  assertValidation(Array.isArray(operationsInput), `Static CIDR ${prefix} 快捷操作必须是数组`);
  if (!operationsInput.length && (input.custom == null || input.custom === "")) return { operations: [], custom: "" };
  assertValidation(operationsInput.length <= MAX_STATIC_ROUTE_FILTER_OPERATIONS, `Static CIDR ${prefix} 快捷操作最多支持 ${MAX_STATIC_ROUTE_FILTER_OPERATIONS} 项`);
  const custom = normalizeBirdBlockSource(input.custom, `Static CIDR ${prefix} 自定义 per-route 源码`);
  assertValidation(Buffer.byteLength(custom, "utf8") <= MAX_STATIC_ROUTE_FILTER_CUSTOM_LENGTH, `Static CIDR ${prefix} 自定义 per-route 源码不能超过 8 KiB`);
  assertValidation(!(custom.startsWith("{") && custom.endsWith("}")), `Static CIDR ${prefix} 自定义 per-route 源码只填写块内容，不包含外层花括号`);
  return {
    operations: operationsInput.map((operation, index) => normalizeStaticRouteFilterOperation(operation, prefix, index)),
    custom,
  };
}

function normalizeNextHop(value: unknown, family: AddressFamily): StaticNextHop {
  const input = record(value, "Static 下一跳必须是对象");
  let iface = input.interface ? String(input.interface).trim() : null;
  const scoped = input.address ? normalizeIPAddress(String(input.address), "Static 下一跳地址", family === "ipv4" ? 4 : 6) : null;
  const { base: address, zone } = scoped ? splitScopedIPAddress(scoped) : { base: null, zone: null };
  assertValidation(!zone || !iface || zone === iface, "Static 下一跳地址 Scope 与出口接口不一致");
  iface ??= zone;
  assertValidation(iface === null || /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/.test(iface), "Static 下一跳接口不合法");
  assertValidation(address || iface, "Static 下一跳必须填写地址或接口");
  assertValidation(!isLinkLocalIPv6(address) || iface, "IPv6 链路本地下一跳必须指定接口");
  assertValidation(!input.onlink || (address && iface), "Static onlink 必须同时指定地址和接口");
  assertValidation(!(input.bfd && input.onlink), "Static BFD 与 Onlink 不能同时启用");
  assertValidation(!input.bfd || address, "Static BFD 必须指定下一跳地址");
  const weight = normalizeOptionalInteger(input.weight, "Static 下一跳权重", 1, 256) ?? 1;
  return { address, interface: iface, weight, bfd: input.bfd === true, onlink: input.onlink === true };
}

function normalizeRoutes(value: unknown, family: AddressFamily): StaticRoute[] {
  if (value === undefined || value === null) return [];
  assertValidation(Array.isArray(value) && value.length <= 1024, "Static 路由列表最多支持 1024 条");
  const routes = value.map((item, index): StaticRoute => {
    const input = record(item, "Static 路由必须是对象");
    const prefix = normalizeBirdPrefixPattern(input.prefix, family === "ipv4" ? 4 : 6);
    assertValidation(isExactPrefix(prefix), "Static 路由必须填写完整 CIDR");
    const type = normalizeEnum(input.type, new Set(["via", "recursive", "blackhole", "unreachable", "prohibit"] as const), "blackhole", "Static 路由类型");
    const hops = input.nextHops ?? [];
    assertValidation(Array.isArray(hops) && hops.length <= 64, "Static 下一跳最多支持 64 个");
    const nextHops = type === "via" ? hops.map(hop => normalizeNextHop(hop, family)) : [];
    assertValidation(type !== "via" || nextHops.length > 0, "Static 转发路由至少需要一个下一跳");
    assertValidation(new Set(nextHops.map(hop => JSON.stringify([hop.address, hop.interface]))).size === nextHops.length, "Static 下一跳重复");
    const recursiveVia = type === "recursive" ? normalizeIPAddress(input.recursiveVia, "Static 递归下一跳", family === "ipv4" ? 4 : 6) : null;
    return { id: normalizeId(input.id ?? `route_${index + 1}`, "Static 路由 ID"), prefix, type, nextHops, recursiveVia, filter: normalizeStaticRouteFilter(input.filter, prefix), enabled: input.enabled !== false };
  });
  assertValidation(new Set(routes.map(route => route.id)).size === routes.length, "Static 路由 ID 重复");
  assertValidation(Buffer.byteLength(JSON.stringify(routes), "utf8") <= 1024 * 1024, "Static 路由配置不能超过 1 MiB");
  return routes;
}

export function staticRouteAction(route: StaticRouteForwarding): string {
  if (route.type === "recursive") return `recursive ${route.recursiveVia}`;
  if (route.type !== "via") return route.type;
  return route.nextHops.map(hop => {
    const via = hop.address ? hop.address : `"${hop.interface}"`;
    return `via ${via}${hop.address && hop.interface ? ` dev "${hop.interface}"` : ""}${hop.onlink ? " onlink" : ""}${hop.bfd ? " bfd" : ""}${hop.weight !== 1 ? ` weight ${hop.weight}` : ""}`;
  }).join(" ");
}

export function normalizeStaticProtocol(inputValue: unknown): StaticProtocol {
  const input = record(inputValue, "Static 资源参数不能为空");
  const family = normalizeEnum(input.family, new Set(["ipv4", "ipv6"] as const), "ipv4", "Static 地址族");
  const defineId = input.defineId === null || input.defineId === undefined || input.defineId === ""
    ? null
    : normalizeId(input.defineId, "Static CIDR Define ID");
  const action = input.action === null || input.action === undefined || input.action === ""
    ? null
    : normalizeStaticRouteAction(input.action, family, "静态路由动作");
  const inherited = actionSignature(action);
  const routeActions = normalizeOverrides(input.routeActions, family, "Static CIDR 动作", MAX_STATIC_ACTION_BYTES,
    (item, prefix) => normalizeStaticRouteAction(item, family, `Static CIDR ${prefix} 动作`),
    item => actionSignature(item) === inherited);
  const routeFilters = normalizeOverrides(input.routeFilters, family, "Static CIDR per-route 配置", MAX_STATIC_ROUTE_FILTER_TOTAL_LENGTH,
    normalizeStaticRouteFilter, emptyFilter, routeActions);
  assertValidation((defineId === null) === (action === null), "Static CIDR Define 与标准动作必须同时设置");
  assertValidation(defineId !== null || !Object.keys(routeActions).length, "未选择 Static CIDR Define 时不能设置逐条动作");
  assertValidation(defineId !== null || !Object.keys(routeFilters).length, "未选择 Static CIDR Define 时不能设置 per-route 配置");
  const raw = normalizeBirdBlockSource(input.raw, "额外 Static 指令");
  const routes = normalizeRoutes(input.routes, family);
  const table = normalizeRoutingTableReference(input.table, family, family === "ipv4" ? "master4" : "master6", "Static");
  const igpTable = input.igpTable ? normalizeId(input.igpTable, "Static IGP 路由表名称") : null;
  assertValidation(igpTable !== "master4" || family === "ipv4", "Static IGP 表地址族不匹配");
  assertValidation(igpTable !== "master6" || family === "ipv6", "Static IGP 表地址族不匹配");
  const legacyImport = normalizeEnum(input.import, STATIC_CHANNEL_POLICIES, "all", "Static Import 设置");
  const importPolicy = normalizeChannelPolicy(input.importPolicy ?? { mode: "form", formAction: legacyImport }, "Static Import", "import");
  assertValidation(["all", "none"].includes(importPolicy.formAction), "Static Import 前缀筛选请使用 Filter");
  assertValidation(action !== null || raw || routes.length, "Static 资源至少需要标准路由或自定义指令");
  const name = normalizeId(input.name, "Static 协议名称");
  assertValidation(!reservedBirdName(name), "Static 协议名称与 Birdbox 内部协议冲突");
  return {
    id: normalizeId(input.id, "Static 资源 ID"),
    nodeId: normalizeId(input.nodeId, "Static 所属节点 ID"),
    label: normalizeLabel(input.label ?? input.name, "Static 显示名称"),
    name,
    family,
    defineId,
    action,
    routeActions,
    routeFilters,
    import: normalizeEnum(input.import, STATIC_CHANNEL_POLICIES, "all", "Static Import 设置"),
    export: normalizeEnum(input.export, STATIC_CHANNEL_POLICIES, "none", "Static Export 设置"),
    raw,
    enabled: input.enabled !== false,
    table, igpTable, checkLink: input.checkLink === true, routes, importPolicy,
  };
}

export function staticRouteDefinitionSignature(action: string, routeFilter: StaticRouteFilter): string {
  return JSON.stringify({ action, ...routeFilter });
}
