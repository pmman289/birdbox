import type {
  Inventory,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
} from "../packages/contracts/src/inventory.js";
import { resourceScopeContains, type NodeScopedResource } from "../packages/contracts/src/resource-scope.js";
import { policySource, protocolPolicyUses, type ProtocolKind, type ProtocolPolicyInventory } from "../packages/contracts/src/policy-uses.js";
import { birdIdentifierList } from "./bird-identifiers.js";
import { assertValidation } from "./bird-normalize-common.js";

const protocolNames = {
  sessions: "BGP",
  statics: "Static",
  sourcePolicies: "SourcePolicy",
  ospf: "OSPF",
  pipes: "Pipe",
  kernels: "Kernel",
} as const satisfies Record<ProtocolKind, string>;

type PolicyKind = "Define" | "Function" | "Filter";
type DependencyKind = PolicyKind | "RPKI" | (typeof protocolNames)[ProtocolKind];
type DependencyInventory = Pick<Inventory, "defines" | "functions" | "filters" | "rpki"> & ProtocolPolicyInventory;

interface DependencyNode {
  kind: DependencyKind;
  name: string;
  enabled: boolean;
  scope: NodeScopedResource;
  order: number;
  edges: DependencyEdge[];
}

interface DependencyEdge {
  provider: DependencyNode;
  symbol: string;
  kernelSelection?: boolean;
}

function sourceReferences(resource: PolicyDefine | PolicyFunction | PolicyFilter): Set<string> {
  const source = policySource(resource);
  if (source === null) return new Set();
  const identifiers = birdIdentifierList(source);
  if ("source" in resource) {
    const declarationName = identifiers.indexOf(resource.name);
    if (declarationName >= 0) identifiers.splice(declarationName, 1);
  }
  return new Set(identifiers);
}

/**
 * Follow declaration order in renderNodeConfig. Textual symbols bind to the
 * declaration available in the consumer's scope. Stored IDs bind directly to
 * the selected record, even when another node owns an identically named one.
 */
function dependencyGraph(inventory: DependencyInventory) {
  const declarations: DependencyNode[] = [];
  const providers = new Map<string, DependencyNode[]>();
  const pending = new Map<DependencyNode, Set<string>>();

  function declare(node: DependencyNode, symbols: (string | null)[]) {
    declarations.push(node);
    for (const symbol of symbols) {
      if (!symbol) continue;
      const matches = providers.get(symbol);
      if (matches) matches.push(node);
      else providers.set(symbol, [node]);
    }
  }

  function policies(kind: PolicyKind, resources: (PolicyDefine | PolicyFunction | PolicyFilter)[]) {
    const byId = new Map<string, DependencyNode>();
    for (const scope of resources) {
      const node: DependencyNode = { kind, name: scope.name, enabled: scope.enabled, order: declarations.length, scope, edges: [] };
      byId.set(scope.id, node);
      pending.set(node, sourceReferences(scope));
      // A stored Filter selection is a policy ID, not a callable symbol.
      declare(node, kind === "Filter" ? [] : [scope.name]);
    }
    return byId;
  }

  const defines = policies("Define", inventory.defines);
  for (const scope of inventory.rpki) {
    const node: DependencyNode = { kind: "RPKI", name: scope.name, enabled: scope.enabled, order: declarations.length, scope, edges: [] };
    declare(node, [scope.name, scope.roa4Table, scope.roa6Table]);
  }
  const functions = policies("Function", inventory.functions);
  const filters = policies("Filter", inventory.filters);
  const selections = { defines, functions, filters };
  const consumers: DependencyNode[] = [];

  for (const use of protocolPolicyUses(inventory)) {
    const node: DependencyNode = {
      kind: protocolNames[use.kind], name: use.name, enabled: use.enabled, order: declarations.length, scope: use.scope, edges: [],
    };
    for (const key of ["defines", "functions", "filters"] as const) {
      for (const id of use.ids[key]) {
        const provider = selections[key].get(id);
        // The protocol validator checks existence, callability and address family.
        if (provider) node.edges.push({ provider, symbol: provider.name, kernelSelection: use.kind === "kernels" });
      }
    }
    if (use.symbols.size) pending.set(node, use.symbols);
    if (use.symbols.size || node.edges.length) consumers.push(node);
  }
  for (const [consumer, symbols] of pending) {
    for (const symbol of symbols) {
      const candidates = providers.get(symbol);
      if (!candidates) continue; // Keywords, local names and external declarations.
      const provider = candidates.find((item) => resourceScopeContains(item.scope, consumer.scope)) ?? candidates[0]!;
      consumer.edges.push({ provider, symbol });
    }
  }
  // Starting at the outermost consumers preserves useful error paths.
  const roots = [...consumers, ...filters.values(), ...functions.values(), ...defines.values()];
  return { declarations, roots };
}

function pathLabel(path: DependencyNode[], tail: DependencyNode): string {
  return [...path, tail].map((node) => `${node.kind} ${node.name}`).join(" -> ");
}

function edgeError(consumer: DependencyNode, edge: DependencyEdge): string | null {
  const { provider } = edge;
  // Explicit Kernel IDs are validated on every targeted node. A global
  // Kernel can select a provider scoped to all currently installed nodes.
  if (!edge.kernelSelection && !resourceScopeContains(provider.scope, consumer.scope)) return "作用域不兼容";
  if (consumer.enabled && !provider.enabled) return "已停用";
  if (provider.order >= consumer.order) return "声明顺序在后";
  return null;
}

/**
 * Two passes give cycle errors precedence over forward-reference errors.
 * Each constraint is local to one edge, so a complete subtree can be reused
 * across roots. Build the human-readable path only if validation fails.
 */
function walk(roots: DependencyNode[], mode: "cycles" | "constraints") {
  const complete = new Set<DependencyNode>();
  const stack: DependencyNode[] = [];
  const positions = new Map<DependencyNode, number>();
  const cursors: number[] = [];
  function enter(node: DependencyNode) {
    positions.set(node, stack.length);
    stack.push(node);
    cursors.push(0);
  }
  for (const root of roots) {
    if (complete.has(root)) continue;
    enter(root);
    while (stack.length) {
      const depth = stack.length - 1;
      const current = stack[depth]!;
      const index = cursors[depth]!;
      const edge = current.edges[index];
      if (!edge) {
        positions.delete(current);
        complete.add(current);
        stack.pop();
        cursors.pop();
        continue;
      }
      cursors[depth] = index + 1;
      const { provider, symbol } = edge;
      if (mode === "constraints") {
        const reason = edgeError(current, edge);
        if (reason) {
          const detail = `（符号 ${symbol}；依赖链：${pathLabel(stack, provider)}）`;
          assertValidation(false, `资源 ${root.name} 引用了${reason}的 ${provider.kind} ${provider.name}${detail}`);
        }
      }
      if (complete.has(provider)) continue;
      const start = positions.get(provider);
      if (start !== undefined) assertValidation(false, `资源依赖形成循环：${pathLabel(stack.slice(start), provider)}`);
      enter(provider);
    }
  }
}

export function validateResourceDependencyGraph(inventory: DependencyInventory): void {
  const { declarations, roots } = dependencyGraph(inventory);
  walk(declarations, "cycles");
  walk(roots, "constraints");
}
