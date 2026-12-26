import crypto from "node:crypto";
import net from "node:net";
import { fail } from "./errors.js";

import type {
  KernelProtocol,
  ManagedNode,
  SourcePolicyEgress,
  SourcePolicyEgressGroup,
  SourcePolicyManualPlan,
  SourcePolicyRuleInstruction,
} from "../packages/contracts/src/index.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import {
  assertValidation,
  normalizeId,
  normalizeIPv4,
  normalizeLabel,
  normalizeMultiNodeResourceScope,
  normalizeOptionalInteger,
} from "./bird-normalize-common.js";

import {
  renderApplyScript, renderCleanupScript, renderSystemdInstallScript, renderSystemdUnit, type MappingRules,
} from "./source-policy-scripts.js";
import { canonicalIPv4Cidr, assertDisjointSources } from "./bird-source-selectors.js";
export { sourcePolicyGatewayConflicts, type SourcePolicyGatewayConflict } from "./bird-source-selectors.js";

type UnknownRecord = Record<string, unknown>;

// agent/network.go validates both arrays of network.ip_rules against this limit.
export const MAX_MANAGED_IP_RULES = 4096;
export const MAX_SOURCE_POLICY_GROUPS = 16;
export const MAX_SOURCE_POLICY_SOURCES_PER_GROUP = 64;
export const SOURCE_POLICY_PRIORITY_MIN = 10000;
export const SOURCE_POLICY_PRIORITY_WIDTH = MAX_SOURCE_POLICY_GROUPS * MAX_SOURCE_POLICY_SOURCES_PER_GROUP;
export const SOURCE_POLICY_PRIORITY_MAX = 32765;
// Gateway destination exceptions must run before every source-policy rule.
// Keep this range below SOURCE_POLICY_PRIORITY_MIN and derive a stable value
// from the gateway address so shared gateways can be deduplicated safely.
export const SOURCE_POLICY_GATEWAY_PRIORITY_MIN = 9000;
export const SOURCE_POLICY_GATEWAY_PRIORITY_WIDTH = 1000;
export const SOURCE_POLICY_TABLE_MIN = 1;
export const SOURCE_POLICY_TABLE_MAX = 2147483647;
export const SOURCE_POLICY_AUTO_TABLE_MIN = 200;
export const SOURCE_POLICY_AUTO_TABLE_MAX = 10000;
const RESERVED_KERNEL_TABLES = new Set([0, 253, 254, 255]);

function record(value: unknown, message: string): UnknownRecord {
  assertValidation(value && typeof value === "object" && !Array.isArray(value), message);
  return value as UnknownRecord;
}

function stableNumber(value: string): number {
  return Number.parseInt(crypto.createHash("sha256").update(value).digest("hex").slice(0, 8), 16);
}

function groupInputSources(input: UnknownRecord): unknown[] {
  const value = input.sources ?? input.sourcePrefixes ?? [];
  assertValidation(Array.isArray(value), "出口组源地址必须是数组");
  return value;
}

function normalizeGroup(inputValue: unknown, index: number): SourcePolicyEgressGroup {
  const input = record(inputValue, "源地址出口组不能为空");
  const sourceInputs = groupInputSources(input);
  assertValidation(sourceInputs.length > 0, "每个出口组至少需要一个源 CIDR");
  assertValidation(sourceInputs.length <= MAX_SOURCE_POLICY_SOURCES_PER_GROUP, `单个出口组最多支持 ${MAX_SOURCE_POLICY_SOURCES_PER_GROUP} 个源 CIDR`);
  const sources = sourceInputs.map((source) => canonicalIPv4Cidr(
    source && typeof source === "object" && !Array.isArray(source)
      ? (source as UnknownRecord).prefix
      : source,
  ));
  assertValidation(new Set(sources).size === sources.length, "同一出口组不能重复使用源 CIDR");
  assertDisjointSources(sources, (a, b) => `同一出口组的源 CIDR 不能重叠：${a} 与 ${b}`);
  const kernelTable = normalizeOptionalInteger(input.kernelTable, "内核路由表", SOURCE_POLICY_TABLE_MIN, SOURCE_POLICY_TABLE_MAX) ?? (SOURCE_POLICY_AUTO_TABLE_MIN + index);
  assertValidation(!RESERVED_KERNEL_TABLES.has(kernelTable), "内核路由表不能使用 0、253、254 或 255");
  return {
    id: normalizeId(input.id ?? `egress_${index + 1}`, "出口组 ID"),
    egressAddress: normalizeIPv4(input.egressAddress ?? input.gateway, "出口地址"),
    sources,
    kernelTable,
    ruleSlot: normalizeOptionalInteger(input.ruleSlot, "规则分配槽位", 0, MAX_SOURCE_POLICY_GROUPS - 1) ?? index,
  };
}

export function normalizeSourcePolicyEgress(inputValue: unknown): SourcePolicyEgress {
  const input = record(inputValue, "源地址出口映射不能为空");
  const groupsInput = input.groups ?? input.mappings;
  assertValidation(Array.isArray(groupsInput), "源地址出口映射必须包含出口组列表");
  assertValidation(groupsInput.length > 0 && groupsInput.length <= MAX_SOURCE_POLICY_GROUPS, `出口组数量必须为 1 到 ${MAX_SOURCE_POLICY_GROUPS}`);
  const groups = groupsInput.map(normalizeGroup);
  assertValidation(new Set(groups.map((group) => group.id)).size === groups.length, "出口组 ID 重复");
  assertValidation(new Set(groups.map((group) => group.egressAddress)).size === groups.length, "同一个映射集不能重复配置出口地址");
  assertValidation(new Set(groups.map((group) => group.ruleSlot)).size === groups.length, "出口组规则分配槽位重复");
  assertValidation(new Set(groups.map((group) => group.kernelTable)).size === groups.length, "出口组内核路由表重复");
  const nodeIds = normalizeMultiNodeResourceScope(input.nodeIds, input.nodeId);
  const rulePriorityBase = normalizeOptionalInteger(input.rulePriorityBase, "规则优先级范围", SOURCE_POLICY_PRIORITY_MIN, SOURCE_POLICY_PRIORITY_MAX - SOURCE_POLICY_PRIORITY_WIDTH + 1) ?? SOURCE_POLICY_PRIORITY_MIN;
  assertValidation(rulePriorityBase + SOURCE_POLICY_PRIORITY_WIDTH - 1 <= SOURCE_POLICY_PRIORITY_MAX, "规则优先级范围超出 Linux 默认规则之前的可用区间");
  const copyInternalRoutes = input.copyInternalRoutes !== false;
  const internalDefineIds = Array.isArray(input.internalDefineIds)
    ? input.internalDefineIds.map((value) => normalizeId(value, "内部路由 Define ID"))
    : [];
  assertValidation(new Set(internalDefineIds).size === internalDefineIds.length, "内部路由 Define 不能重复选择");
  return {
    id: normalizeId(input.id, "源地址出口映射 ID"),
    label: normalizeLabel(input.label ?? input.name, "源地址出口映射名称"),
    enabled: input.enabled !== false,
    nodeIds,
    groups,
    rulePriorityBase,
    copyInternalRoutes,
    internalDefineIds,
  };
}

/** Apply only to changes requiring an Agent RPC. Existing inventories and
 * manual Linux mappings can contain a larger set and must remain readable. */
export function assertAgentRuleBudget(node: ManagedNode, count: number): void {
  if (node.transport === "agent" && count > MAX_MANAGED_IP_RULES) fail(400,
    `节点 ${node.name} 的源地址出口规则共 ${count} 条，超过 Agent 的 ${MAX_MANAGED_IP_RULES} 条上限（含去重后的出口地址例外）`, "IP_RULE_LIMIT");
}

/** Each policy reserves a complete priority block even when only one group is active. */
export function validateNodeSourcePolicies(name: string, policies: readonly SourcePolicyEgress[]): void {
  const active = policies.filter((policy) => policy.enabled);
  if (!active.length) return;
  const sources = active.flatMap((policy) => policy.groups.flatMap((group) => group.sources));
  assertDisjointSources(sources, (a, b) => `节点 ${name} 的源 CIDR ${a} 与 ${b} 存在出口映射冲突`);
  const tables = new Set<number>();
  for (const policy of active) {
    for (const { kernelTable } of policy.groups) {
      assertValidation(!tables.has(kernelTable), `节点 ${name} 的内核路由表 ${kernelTable} 被多个源地址出口映射占用`);
      tables.add(kernelTable);
    }
  }
  const bases = active.map((policy) => policy.rulePriorityBase).sort((a, b) => a - b);
  for (let i = 1; i < bases.length; i++) {
    const base = bases[i]!;
    assertValidation(base - bases[i - 1]! >= SOURCE_POLICY_PRIORITY_WIDTH, `节点 ${name} 的规则 priority ${base} 被多个源地址出口映射占用`);
  }
}

function nextFree<T>(values: ReadonlySet<T>, candidates: Iterable<T>): T | null {
  for (const candidate of candidates) if (!values.has(candidate)) return candidate;
  return null;
}

function allocateKernelTable(used: ReadonlySet<number>): number {
  for (let table = SOURCE_POLICY_AUTO_TABLE_MIN; table <= SOURCE_POLICY_AUTO_TABLE_MAX; table += 1) {
    if (!RESERVED_KERNEL_TABLES.has(table) && !used.has(table)) return table;
  }
  assertValidation(false, "自动分配的 Linux 内核路由表空间已耗尽；请为出口组手工指定 table ID");
}

function allocatePriorityBase(id: string, used: readonly number[], pending: Set<number>): number {
  const ranges = [
    ...used.map(start => ({ start, end: start + SOURCE_POLICY_PRIORITY_WIDTH })),
    ...[...pending].map(start => ({ start, end: start + 1 })),
  ];
  const slots = Math.floor((SOURCE_POLICY_PRIORITY_MAX - SOURCE_POLICY_PRIORITY_MIN + 1) / SOURCE_POLICY_PRIORITY_WIDTH);
  const start = stableNumber(id) % Math.max(slots, 1);
  for (let offset = 0; offset < slots; offset += 1) {
    const slot = (start + offset) % slots;
    const candidate = SOURCE_POLICY_PRIORITY_MIN + slot * SOURCE_POLICY_PRIORITY_WIDTH;
    if (ranges.every(range => candidate >= range.end || candidate + SOURCE_POLICY_PRIORITY_WIDTH <= range.start)) return candidate;
  }
  // Custom bases can straddle two aligned slots. Search the actual gaps
  // before reporting exhaustion, leaving every existing block untouched.
  let first = SOURCE_POLICY_PRIORITY_MIN;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (first + SOURCE_POLICY_PRIORITY_WIDTH <= range.start) return first;
    first = Math.max(first, range.end);
  }
  if (first + SOURCE_POLICY_PRIORITY_WIDTH - 1 <= SOURCE_POLICY_PRIORITY_MAX) return first;
  assertValidation(false, "Linux 源地址策略规则优先级空间已耗尽");
}

export function prepareSourcePolicyEgress(
  inputValue: unknown,
  previous: SourcePolicyEgress | null,
  existing: readonly SourcePolicyEgress[],
  makeId: (prefix: string) => string,
  kernels: readonly KernelProtocol[] = [],
  pending: ReadonlyMap<string, readonly SourcePolicyRuleInstruction[]> = new Map(),
): SourcePolicyEgress {
  const requested = record(inputValue, "源地址出口映射不能为空");
  const input = { ...(previous ?? {}), ...requested } as UnknownRecord;
  for (const [legacy, modern] of [["nodeId", "nodeIds"], ["mappings", "groups"], ["name", "label"]] as const) {
    if (Object.hasOwn(requested, legacy) && !Object.hasOwn(requested, modern)) delete input[modern];
  }
  const id = normalizeId(input.id ?? previous?.id ?? makeId("source_policy"), "源地址出口映射 ID");
  const rawGroups = input.groups ?? input.mappings;
  assertValidation(Array.isArray(rawGroups), "源地址出口映射必须包含出口组列表");
  assertValidation(rawGroups.length > 0 && rawGroups.length <= MAX_SOURCE_POLICY_GROUPS, `出口组数量必须为 1 到 ${MAX_SOURCE_POLICY_GROUPS}`);
  const nodeIds = normalizeMultiNodeResourceScope(input.nodeIds, input.nodeId);
  const usedTables = new Set<number>();
  const occupied = new Set<number>();
  for (const [nodeId, rules] of pending) {
    if (nodeIds && !nodeIds.includes(nodeId)) continue;
    for (const rule of rules) {
      if (rule.kind !== "source") continue;
      usedTables.add(rule.table);
      occupied.add(rule.priority);
    }
  }
  const intersects = (resource: KernelProtocol | SourcePolicyEgress) =>
    nodeIds === null || nodeIds.some((nodeId) => resourceAppliesToNode(resource, nodeId));
  const otherPolicies = existing.filter((item) => item.id !== previous?.id && item.id !== id && intersects(item));
  const previousById = new Map((previous?.groups ?? []).map((group) => [group.id, group]));
  const previousByAddress = new Map((previous?.groups ?? []).map((group) => [group.egressAddress, group]));
  const requestedGroups = rawGroups.map((value) => {
    const raw = record(value, "源地址出口组不能为空");
    const requestedId = raw.id === undefined ? null : normalizeId(raw.id, "出口组 ID");
    const address = normalizeIPv4(raw.egressAddress ?? raw.gateway, "出口地址");
    const old = (requestedId ? previousById.get(requestedId) : null) ?? previousByAddress.get(address) ?? null;
    const retain = old && (old.egressAddress === address || !usedTables.has(old.kernelTable));
    const table = normalizeOptionalInteger(raw.kernelTable, "内核路由表", SOURCE_POLICY_TABLE_MIN, SOURCE_POLICY_TABLE_MAX)
      ?? (retain ? old.kernelTable : undefined);
    const slot = old?.ruleSlot ?? normalizeOptionalInteger(raw.ruleSlot, "规则分配槽位", 0, MAX_SOURCE_POLICY_GROUPS - 1);
    return { raw, requestedId, address, old, table, slot };
  });
  // Reserve all explicit and retained allocations before assigning a new group.
  // Otherwise an early automatic group can steal a later group's requested table.
  const usedSlots = new Set<number>();
  for (const { table, slot } of requestedGroups) {
    if (table !== undefined) usedTables.add(table);
    if (slot !== null) usedSlots.add(slot);
  }
  for (const resource of otherPolicies) {
    for (const group of resource.groups) usedTables.add(group.kernelTable);
  }
  for (const kernel of kernels) {
    if (kernel.ipv4 && intersects(kernel)) usedTables.add(kernel.table ?? 254);
  }
  const slots = Array.from({ length: MAX_SOURCE_POLICY_GROUPS }, (_, index) => index);
  const groups = requestedGroups.map(({ raw, requestedId, address, old, table, slot }) => {
    const groupId = old?.id ?? requestedId ?? makeId("source_gateway");
    const ruleSlot = slot ?? nextFree(usedSlots, slots);
    assertValidation(ruleSlot !== null, "规则分配槽位已耗尽");
    usedSlots.add(ruleSlot);
    const kernelTable = table ?? allocateKernelTable(usedTables);
    usedTables.add(kernelTable);
    return { ...raw, id: groupId, egressAddress: address, ruleSlot, kernelTable };
  });
  const usedBases = otherPolicies.map((resource) => resource.rulePriorityBase);
  const rulePriorityBase = previous?.rulePriorityBase ?? normalizeOptionalInteger(input.rulePriorityBase, "规则优先级范围", SOURCE_POLICY_PRIORITY_MIN, SOURCE_POLICY_PRIORITY_MAX - SOURCE_POLICY_PRIORITY_WIDTH + 1) ?? allocatePriorityBase(id, usedBases, occupied);
  return normalizeSourcePolicyEgress({ ...input, id, groups, rulePriorityBase });
}

function token(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function sourcePolicyNames(resource: SourcePolicyEgress, group: SourcePolicyEgressGroup): {
  table: string;
  staticProtocol: string;
  kernelProtocol: string;
  filter: string;
  pipe: string;
} {
  const suffix = token(`${resource.id}:${group.id}`);
  return {
    table: `bb_spe_t_${suffix}`,
    staticProtocol: `bb_spe_s_${suffix}`,
    kernelProtocol: `bb_spe_k_${suffix}`,
    filter: `bb_spe_f_${suffix}`,
    pipe: `bb_spe_p_${suffix}`,
  };
}

export function sourcePolicyRules(resource: SourcePolicyEgress): SourcePolicyRuleInstruction[] {
  return resource.groups.flatMap((group) => group.sources.map((source, index) => ({
    priority: resource.rulePriorityBase + group.ruleSlot * MAX_SOURCE_POLICY_SOURCES_PER_GROUP + index,
    source,
    destination: null,
    kind: "source" as const,
    table: group.kernelTable,
    egressAddress: group.egressAddress,
    groupId: group.id,
  })));
}

export function gatewayPriority(address: string): number {
  return SOURCE_POLICY_GATEWAY_PRIORITY_MIN + stableNumber(`gateway:${address}`) % SOURCE_POLICY_GATEWAY_PRIORITY_WIDTH;
}

/** Rules that keep recursive BIRD next hops on the normal underlay table. */
export function sourcePolicyGatewayRules(resource: SourcePolicyEgress): SourcePolicyRuleInstruction[] {
  return resource.groups.map((group) => ({
    priority: gatewayPriority(group.egressAddress),
    source: null,
    destination: `${group.egressAddress}/32`,
    kind: "gateway" as const,
    // Linux table 254 is the built-in main table. It is only valid for the
    // destination exception; ordinary source rules cannot target it.
    table: 254,
    egressAddress: group.egressAddress,
    groupId: group.id,
  }));
}

export function ruleKey(rule: SourcePolicyRuleInstruction): string {
  return `${rule.kind}|${rule.priority}|${rule.source ?? ""}|${rule.destination ?? ""}|${rule.table}`;
}

export function uniqueRules(rules: readonly SourcePolicyRuleInstruction[]): SourcePolicyRuleInstruction[] {
  return [...new Map(rules.map((rule) => [ruleKey(rule), rule])).values()];
}

/** Build the complete managed rule set for one node, deduplicating gateways. */
export function sourcePolicyManagedRules(resources: readonly SourcePolicyEgress[]): SourcePolicyRuleInstruction[] {
  const gateways = new Map<string, SourcePolicyRuleInstruction>();
  for (const resource of resources) {
    for (const rule of sourcePolicyGatewayRules(resource)) {
      const key = `${rule.destination}|${rule.table}`;
      if (!gateways.has(key)) gateways.set(key, rule);
    }
  }
  return uniqueRules([
    ...gateways.values(),
    ...resources.flatMap((resource) => sourcePolicyRules(resource)),
  ]);
}

/**
 * The gateway node must keep using its normal underlay route. Installing a
 * source rule on that node would make recursive gateway resolution point back
 * at the node itself and can shadow an existing local NAT/masquerade setup.
 */
export function sourcePolicyForNode(resource: SourcePolicyEgress, node: ManagedNode): SourcePolicyEgress | null {
  const localAddress = node.igpAddress && net.isIPv4(node.igpAddress) ? node.igpAddress : null;
  const groups = localAddress
    ? resource.groups.filter((group) => group.egressAddress !== localAddress)
    : [...resource.groups];
  return groups.length ? { ...resource, groups } : null;
}

export function sourcePolicyManagedRulesForNode(
  resources: readonly SourcePolicyEgress[],
  node: ManagedNode,
): SourcePolicyRuleInstruction[] {
  return sourcePolicyManagedRules(resources.flatMap((resource) => {
    const scoped = sourcePolicyForNode(resource, node);
    return scoped ? [scoped] : [];
  }));
}

export function renderSourcePolicyEgress(
  resourceInput: unknown,
  internalDefineNames: readonly string[] = [],
): string {
  return renderSourcePolicy(normalizeSourcePolicyEgress(resourceInput), internalDefineNames);
}

export function renderSourcePolicy(resource: SourcePolicyEgress, internalDefineNames: readonly string[]): string {
  if (!resource.enabled) return "";
  let output = `\n# birdbox-source-policy id=${resource.id} label=${resource.label}\n`;
  for (const group of resource.groups) {
    const names = sourcePolicyNames(resource, group);
    output += `\nipv4 table ${names.table};\n`;
    if (resource.copyInternalRoutes && internalDefineNames.length) {
      output += `\nfilter ${names.filter} {\n`;
      for (const define of internalDefineNames) output += `  if net ~ ${define} then accept;\n`;
      output += "  reject;\n}\n";
      output += `\nprotocol pipe ${names.pipe} {\n  table master4;\n  peer table ${names.table};\n  import none;\n  export filter ${names.filter};\n}\n`;
    }
    output += `\nprotocol static ${names.staticProtocol} {\n  ipv4 { table ${names.table}; };\n  igp table master4;\n  route 0.0.0.0/0 recursive ${group.egressAddress};\n}\n`;
    output += `\nprotocol kernel ${names.kernelProtocol} {\n  kernel table ${group.kernelTable};\n  ipv4 {\n    table ${names.table};\n    import none;\n    export all;\n  };\n}\n`;
  }
  return output;
}

function mappingRules(node: ManagedNode, resource: SourcePolicyEgress | null, id: string): MappingRules {
  const active = resource?.enabled && resourceAppliesToNode(resource, node.id) && sourcePolicyForNode(resource, node);
  return { id, sources: active ? sourcePolicyRules(active) : [], gateways: active ? sourcePolicyGatewayRules(active) : [] };
}

export function sourcePolicyManualPlan(
  node: ManagedNode,
  current: SourcePolicyEgress | null,
  previous: SourcePolicyEgress | null,
  operation: SourcePolicyManualPlan["operation"],
  birdConfig: string,
  nodeManagedRules: readonly SourcePolicyRuleInstruction[] | null = null,
  nodePolicies: readonly SourcePolicyEgress[] = [],
  options: {
    preview?: boolean;
    task?: { resourceId: string; resourceLabel: string; previousRules: SourcePolicyRuleInstruction[] };
  } = {},
): SourcePolicyManualPlan {
  const id = current?.id ?? previous?.id ?? options.task?.resourceId ?? "source_policy";
  const mapping = mappingRules(node, current, id);
  const old = mappingRules(node, previous, id);
  const { sources: rules, gateways: gatewayRules } = mapping;
  const ownRules = [...gatewayRules, ...rules];
  const remaining = new Set((nodeManagedRules ?? ownRules).map(ruleKey));
  // A later mapping can reuse the exact selector, priority and table of a
  // retired mapping. Protect both sources and gateways still in the inventory.
  const history = uniqueRules([...(options.task?.previousRules ?? []), ...old.sources, ...old.gateways]);
  const obsolete = history.filter(rule => !remaining.has(ruleKey(rule)));
  const removeRules = obsolete.filter(rule => rule.kind === "source");
  const removeGatewayRules = obsolete.filter(rule => rule.kind === "gateway");
  const removeManagedRules = [...removeRules, ...removeGatewayRules];
  const platform = node.mainConfigPath === "/etc/bird.conf" ? "openwrt" : "linux";
  const management = node.transport === "agent" ? "agent" : node.transport === "local" ? "local" : "manual";
  const managedRules = management === "agent" && nodeManagedRules ? [...nodeManagedRules] : ownRules;
  const upgradeRequired = management === "manual";
  const linux = !options.preview && platform === "linux";
  const applyScript = linux && rules.length ? renderApplyScript(mapping, removeManagedRules) : null;
  const cleanupScript = options.preview ? null : renderCleanupScript(removeManagedRules);
  const systemdUnit = linux && rules.length ? renderSystemdUnit(mapping) : null;
  const siblings = !linux || management === "agent" ? [] : nodePolicies
    .filter(policy => policy.id !== id && resourceAppliesToNode(policy, node.id))
    .map(policy => mappingRules(node, policy, policy.id));
  const shared = new Set(siblings.flatMap(other => other.gateways.map(ruleKey)));
  const systemdInstallScript = linux && (rules.length || removeManagedRules.length || options.task)
    ? renderSystemdInstallScript(mapping, removeManagedRules, siblings, history.filter(rule => shared.has(ruleKey(rule))))
    : null;
  const warning = upgradeRequired
    ? `节点“${node.name}”仍使用旧 SSH 管理方式。请先升级为 Agent，源地址出口系统规则才能自动下发。`
    : management === "local" ? `本机节点“${node.name}”的 BIRD 配置由 Birdbox 下发；系统 ip rule 需按下方计划手工执行。` : null;
  const instructions = options.preview ? [] : management === "agent"
    ? [
        "系统 ip rule 将由节点 Agent 自动下发并保持幂等。",
        "可使用节点运行详情核对 ip rule 与策略路由表。",
      ]
    : platform === "openwrt"
    ? [
        "在 LuCI 的 Network -> Routing -> IPv4 Rules 中添加或更新以下规则。",
        "规则的 Priority、源地址/目标地址和 Lookup table 必须与清单完全一致。",
        "完成后重新读取 BIRD 路由，确认对应表中存在递归默认路由。",
      ]
    : [
        "以 root 身份执行脚本；Birdbox 不会自动修改 ip rule。",
        "需要开机持久化时，可直接执行下方生成的 systemd 安装/更新脚本。",
        "执行后使用 ip -4 rule show 和 ip -4 route show table <table> 验证。",
      ];
  return {
    operation,
    resourceId: id,
    resourceLabel: current?.label ?? previous?.label ?? options.task?.resourceLabel ?? "源地址出口映射",
    nodeId: node.id,
    nodeName: node.name,
    platform,
    birdConfig,
    rules,
    removeRules,
    gatewayRules,
    removeGatewayRules,
    managedRules,
    removeManagedRules,
    applyScript,
    cleanupScript,
    systemdUnit,
    systemdInstallScript,
    instructions,
    management,
    upgradeRequired,
    warning,
  };
}
