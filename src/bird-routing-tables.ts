import type {
  AddressFamily,
  BgpSession,
  Inventory,
  KernelProtocol,
  PipeProtocol,
  PipeTableReference,
  SourcePolicyEgress,
  StaticProtocol,
} from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { assertValidation, normalizeEnum, normalizeId, reservedBirdName } from "./bird-normalize-common.js";
import { sourcePolicyForNode, sourcePolicyNames } from "./bird-source-policy.js";

export const FAMILIES = ["ipv4", "ipv6"] as const satisfies readonly AddressFamily[];

export function masterTable(family: AddressFamily): string {
  return family === "ipv4" ? "master4" : "master6";
}

export function assertTableFamily(name: string, family: AddressFamily, label: string): void {
  assertValidation(name !== "master4" || family === "ipv4", `${label} 的 master4 只能用于 IPv4`);
  assertValidation(name !== "master6" || family === "ipv6", `${label} 的 master6 只能用于 IPv6`);
}

export function normalizeRoutingTableReference(
  value: unknown, family: AddressFamily, fallback?: string, label = "Pipe",
): PipeTableReference {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const name = normalizeId(input.name ?? fallback, `${label} 路由表名称`);
  const source = normalizeEnum(input.source, new Set(["existing", "managed"] as const), "existing", `${label} 路由表来源`);
  assertTableFamily(name, family, label);
  if (source === "managed") {
    assertValidation(name !== "master4" && name !== "master6", "内置路由表不能重复创建");
    assertValidation(!reservedBirdName(name), "路由表名称与 BIRD 内部标识符冲突");
    assertValidation(!name.startsWith("bb_spe_"), "源地址出口映射内部表只能引用，不能重复创建");
  }
  return { name, source };
}

interface Table {
  name: string;
  family: AddressFamily;
}

/** One namespace per node. Only managed owners emit a declaration, in the
 * order of their first managed reference. Disabled owners retain this right. */
export class NodeRoutingTables {
  readonly names = new Map<string, AddressFamily>();
  readonly managed = new Map<string, AddressFamily>();

  constructor(pipes: readonly PipeProtocol[], statics: readonly StaticProtocol[], kernels: readonly KernelProtocol[]) {
    for (const family of FAMILIES) this.reference(masterTable(family), family);
    for (const pipe of pipes) {
      this.reference(pipe.table.name, pipe.family, pipe.table.source);
      this.reference(pipe.peerTable.name, pipe.family, pipe.peerTable.source);
    }
    for (const item of statics) {
      if (item.table) this.reference(item.table.name, item.family, item.table.source);
      if (item.igpTable) this.reference(item.igpTable, item.family);
    }
    for (const item of kernels) {
      for (const family of FAMILIES) {
        const ref = item.tables?.[family];
        if (item[family] && ref) this.reference(ref.name, family, ref.source);
      }
    }
  }

  reference(name: string, family: AddressFamily, source: PipeTableReference["source"] = "existing") {
    const known = this.names.get(name);
    assertValidation(!known || known === family, `路由表 ${name} 的地址族冲突`);
    this.names.set(name, family);
    if (source === "managed") this.managed.set(name, family);
  }

  addSessions(sessions: readonly BgpSession[]) {
    for (const session of sessions) {
      for (const family of FAMILIES) {
        const channel = session.channels[family];
        // Disabled channels retain dormant operator choices but emit no table reference.
        if (channel.enabled && channel.table) this.reference(channel.table, family);
        // BGP IGP tables resolve next hops. An IPv4 channel can use IPv6
        // reachability, so its IGP table does not establish a channel family.
      }
    }
  }

  addSourcePolicies(policies: readonly SourcePolicyEgress[]) {
    for (const policy of policies) {
      for (const group of policy.groups) this.reference(sourcePolicyNames(policy, group).table, "ipv4");
    }
  }
}

export function pipeManagedTables(
  pipes: readonly PipeProtocol[], statics: readonly StaticProtocol[] = [], kernels: readonly KernelProtocol[] = [],
): Table[] {
  const { managed } = new NodeRoutingTables(pipes, statics, kernels);
  return Array.from(managed, ([name, family]) => ({ name, family }));
}

/** Inventory-only suggestions. Node preflight verifies external declarations. */
export function knownPipeTables(state: Inventory): Array<Table & { nodeId: string; source: PipeTableReference["source"] }> {
  return state.nodes.flatMap((node) => {
    const tables = new NodeRoutingTables(
      state.pipeProtocols.filter((item) => resourceAppliesToNode(item, node.id)),
      state.staticProtocols.filter((item) => item.nodeId === node.id),
      state.kernelProtocols.filter((item) => resourceAppliesToNode(item, node.id)),
    );
    for (const item of state.sourcePolicies) {
      if (!item.enabled || !resourceAppliesToNode(item, node.id)) continue;
      const source = sourcePolicyForNode(item, node);
      if (source) tables.addSourcePolicies([source]);
    }
    tables.addSessions(state.sessions.filter((item) => item.nodeId === node.id));
    return Array.from(tables.names, ([name, family]) => ({
      name, nodeId: node.id, family, source: tables.managed.has(name) ? "managed" as const : "existing" as const,
    }));
  });
}
