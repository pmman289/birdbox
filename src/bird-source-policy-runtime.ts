import type { SourcePolicyRuntimeResponse } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import {
  sourcePolicyForNode,
  sourcePolicyManagedRules,
  sourcePolicyManagedRulesForNode,
  sourcePolicyNames,
  SOURCE_POLICY_PRIORITY_MAX,
  SOURCE_POLICY_TABLE_MAX,
} from "./bird-source-policy.js";
import { canonicalIPv4Cidr } from "./bird-source-selectors.js";
import { mapRuntimeNodes, protocolOutput, timedRead, RUNTIME_READ_TIMEOUT_MS } from "./runtime-query.js";
import { parseSystemProtocolRuntime } from "./bird-system-runtime.js";
import { executeNodeCommand, executeNodeRpc } from "./node-executor.js";

type NodeRuntime = SourcePolicyRuntimeResponse["nodes"][number];
type ActualRule = NodeRuntime["rules"]["unexpected"][number];
interface SystemSnapshot {
  rules: ActualRule[];
  rawRules: unknown[];
  tables: Array<{ table: number; routes: Array<Record<string, unknown>>; truncated: boolean; error: string | null }>;
  persistence: { state: NodeRuntime["rules"]["persistence"]; error: string | null };
}
const message = (e: unknown) => (e instanceof Error ? e.message : "节点检查失败");
const key = (r: { priority: number; table: number; source?: string | null; destination?: string | null }) =>
  `${r.priority}|${r.source ?? ""}|${r.destination ?? ""}|${r.table}`;

// Match installedIPRule in agent/network_state.go. An omitted selector is
// distinct from a malformed selector, which must never become a catch-all.
function selector(address: unknown, length: unknown): string | undefined | null {
  if (length !== undefined &&
      (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > 32)) return null;
  if (address === undefined || address === "all") return length === undefined || length === 0 ? undefined : null;
  if (typeof address !== "string" || !address || address.length > 18 || address.trim() !== address) return null;
  const slash = address.indexOf("/");
  if (slash >= 0 && length !== undefined && address.slice(slash + 1) !== String(length)) return null;
  if (address === "0.0.0.0/0") return undefined;
  try {
    return canonicalIPv4Cidr(slash >= 0 ? address : `${address}/${length ?? 32}`);
  } catch {
    return null;
  }
}

const ruleFields = new Set(["priority", "src", "srclen", "dst", "dstlen", "table", "protocol"]);

function manualRule(raw: Record<string, unknown>): ActualRule | null {
  if (Object.keys(raw).some(field => !ruleFields.has(field))) return null;
  const { priority } = raw;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 1 || priority > SOURCE_POLICY_PRIORITY_MAX)
    return null;
  const table = raw.table === "main" ? 254
    : typeof raw.table === "string" && /^\+?\d+$/.test(raw.table) ? Number(raw.table) : raw.table;
  if (typeof table !== "number" || !Number.isInteger(table) || table < 1 || table > SOURCE_POLICY_TABLE_MAX ||
      table === 253 || table === 255) return null;
  const source = selector(raw.src, raw.srclen);
  const destination = selector(raw.dst, raw.dstlen);
  if (source === null || destination === null) return null;
  // Only the gateway exception uses the main table. If both ends are
  // wildcarded the table determines which /0 the rule represents.
  if (table === 254) return source ? null : { priority, table, destination: destination ?? "0.0.0.0/0" };
  return destination ? null : { priority, table, source: source ?? "0.0.0.0/0" };
}

async function inspectSystem(
  node: ManagedNode,
  tables: number[],
  priorities: number[],
  signal: AbortSignal,
): Promise<SystemSnapshot> {
  if (node.transport === "agent") {
    const result = await executeNodeRpc(
      node,
      "network.ip_rules.inspect",
      { tables, priorities },
      RUNTIME_READ_TIMEOUT_MS,
      signal,
    );
    if (result.code === "METHOD_NOT_ALLOWED")
      throw new Error("当前 Agent 不支持系统规则检查，请先升级 Agent；BIRD 协议状态仍可查看");
    if (!result.ok) throw new Error(result.stderr || "无法检查系统规则，请确认 Agent 已升级并且节点在线");
    const parsed = JSON.parse(result.stdout) as SystemSnapshot;
    if (
      !Array.isArray(parsed.rules) ||
      !Array.isArray(parsed.rawRules) ||
      !Array.isArray(parsed.tables) ||
      parsed.rules.some(rule => !rule || !Number.isSafeInteger(rule.priority) || !Number.isSafeInteger(rule.table)) ||
      parsed.tables.some(
        table =>
          !table ||
          !Number.isSafeInteger(table.table) ||
          !Array.isArray(table.routes) ||
          table.routes.some(route => !route || typeof route !== "object"),
      ) ||
      !parsed.persistence ||
      !["ready", "pending", "missing", "error"].includes(parsed.persistence.state)
    )
      throw new Error("Agent 返回的系统规则检查结果不完整，请升级 Agent");
    return parsed;
  }
  const rules = await executeNodeCommand(node, "ip -j -4 rule show", { timeout: RUNTIME_READ_TIMEOUT_MS, signal });
  if (!rules.ok) throw new Error(rules.stderr || rules.stdout || "无法读取 Linux 策略规则");
  const wanted = new Set(priorities);
  const rawRules = (JSON.parse(rules.stdout) as Array<Record<string, unknown>>).filter(
    rule => typeof rule?.priority === "number" && wanted.has(rule.priority),
  );
  return {
    rules: rawRules.map(manualRule).filter((r): r is ActualRule => r !== null),
    rawRules: rawRules.slice(0, 200),
    persistence: { state: "manual", error: null },
    tables: await Promise.all(
      tables.map(async table => {
        try {
          const result = await executeNodeCommand(node, `ip -j -4 route show table ${table}`, {
            timeout: RUNTIME_READ_TIMEOUT_MS,
            signal,
          });
          if (!result.ok && !/FIB table does not exist/i.test(result.stderr))
            throw new Error(result.stderr || result.stdout || "内核路由查询失败");
          const routes = result.ok ? (JSON.parse(result.stdout) as Array<Record<string, unknown>>) : [];
          return { table, routes: routes.slice(0, 200), truncated: routes.length > 200, error: null };
        } catch (e) {
          return { table, routes: [], truncated: false, error: message(e) };
        }
      }),
    ),
  };
}

export async function inspectSourcePolicyRuntime(
  inventory: Inventory,
  resource: SourcePolicyEgress,
  parent?: AbortSignal,
): Promise<SourcePolicyRuntimeResponse> {
  const nodes = await mapRuntimeNodes(
    inventory.nodes.filter(node => resourceAppliesToNode(resource, node.id)),
    parent,
    async (node, signal): Promise<NodeRuntime> => {
      const scoped = sourcePolicyForNode(resource, node),
        owned = sourcePolicyManagedRules([resource]);
      const expected = resource.enabled ? sourcePolicyManagedRulesForNode([resource], node) : [];
      const allExpected = new Set(
        sourcePolicyManagedRulesForNode(
          inventory.sourcePolicies.filter(item => item.enabled && resourceAppliesToNode(item, node.id)),
          node,
        ).map(key),
      );
      const tables = resource.groups.map(group => group.kernelTable);
      const priorities = [...new Set(owned.map(rule => rule.priority))];
      const systemPromise = timedRead(
        RUNTIME_READ_TIMEOUT_MS,
        current => inspectSystem(node, tables, priorities, current),
        undefined,
        signal,
      ).then(
        value => ({ value, error: null }),
        e => ({ value: null, error: message(e) }),
      );
      // A node has a bounded background RPC queue. Inspect one group's protocols
      // at a time while keeping independent nodes and the system snapshot parallel.
      const deadline = Date.now() + RUNTIME_READ_TIMEOUT_MS;
      const groupsPromise = (async () => {
        const groups: Array<Omit<NodeRuntime["groups"][number], "kernelRoutes" | "routesTruncated" | "routeError">> = [];
        for (const group of resource.groups) {
          parent?.throwIfAborted();
          const names = sourcePolicyNames(resource, group),
            skipped = !scoped?.groups.some(g => g.id === group.id);
          const instances = [
            { name: names.staticProtocol, kind: "Static" as const },
            { name: names.kernelProtocol, kind: "Kernel" as const },
            ...(resource.copyInternalRoutes && resource.internalDefineIds.length
              ? [{ name: names.pipe, kind: "Pipe" as const }]
              : []),
          ];
          const protocols = skipped
            ? []
            : await Promise.all(
                instances.map(async instance => {
                  if (!resource.enabled) return { ...instance, state: "disabled" as const, raw: "", error: null };
                  try {
                    if (Date.now() >= deadline) throw new Error("节点运行态检查超时，请刷新后重试");
                    const output = await protocolOutput(
                      node,
                      instance.name,
                      Math.min(10_000, deadline - Date.now()),
                      signal,
                    );
                    return {
                      ...instance,
                      state: parseSystemProtocolRuntime(output, instance.name, instance.kind).state,
                      raw: output,
                      error: null,
                    };
                  } catch (e) {
                    return { ...instance, state: "error" as const, raw: "", error: message(e) };
                  }
                }),
              );
          groups.push({
            groupId: group.id,
            egressAddress: group.egressAddress,
            table: names.table,
            kernelTable: group.kernelTable,
            skipped,
            protocols,
          });
        }
        return groups;
      })();
      const [system, groups] = await Promise.all([systemPromise, groupsPromise]);
      // One kernel entry satisfies all owners of a shared gateway. Any
      // further copy is unexpected, including a duplicate of an owned rule.
      const installed = new Set<string>();
      const unexpected: ActualRule[] = [];
      for (const rule of system.value?.rules ?? []) {
        const id = key(rule);
        if (!allExpected.has(id) || installed.has(id)) unexpected.push(rule);
        else installed.add(id);
      }
      const missing = expected.filter(rule => !installed.has(key(rule)));
      return {
        nodeId: node.id,
        lastCheckedAt: new Date().toISOString(),
        rules: {
          expected: expected.length,
          installed: system.error ? null : expected.length - missing.length,
          missing: system.error ? [] : missing,
          unexpected,
          persistence: system.value?.persistence.state ?? "unknown",
          error: system.error ?? system.value?.persistence.error ?? null,
          raw: system.value ? JSON.stringify(system.value.rawRules, null, 2) : "",
        },
        groups: groups.map(group => {
          const table = system.value?.tables.find(t => t.table === group.kernelTable);
          return {
            ...group,
            kernelRoutes: (table?.routes ?? []).map(route => ({
              prefix: String(route.dst ?? "default"),
              gateway: route.gateway ? String(route.gateway) : null,
              interface: route.dev ? String(route.dev) : null,
              type: String(route.type ?? "unicast"),
              raw: JSON.stringify(route, null, 2),
            })),
            routesTruncated: table?.truncated ?? false,
            routeError: system.error ?? table?.error ?? (!table ? "节点未返回此内核表的检查结果" : null),
          };
        }),
      };
    },
  );
  return { resourceId: resource.id, nodes };
}
