import type { BirdExtension, Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode, type NodeScopedResource } from "../packages/contracts/src/resource-scope.js";
import { policyBindings } from "./bird-bindings.js";
import { assertValidation, normalizeNode, normalizePeer } from "./bird-normalize-common.js";
import { normalizePipeProtocol } from "./bird-pipe.js";
import { normalizeDefine, normalizePolicyFilter, normalizePolicyFunction } from "./bird-policy-resources.js";
import { renderBgpForNode } from "./bird-render-bgp.js";
import { renderOspfForNode } from "./bird-render-ospf.js";
import { renderResources, renderSourcePolicies } from "./bird-render-resources.js";
import { renderStaticProtocols } from "./bird-render-static.js";
import { renderNodeProtocols, renderPipes } from "./bird-render-system.js";
import { NodeRoutingTables } from "./bird-routing-tables.js";
import { normalizeRPKISource } from "./bird-rpki.js";
import { normalizeSession } from "./bird-session.js";
import { normalizeStaticProtocol } from "./bird-static.js";
import { normalizeSourcePolicyEgress } from "./bird-source-policy.js";
import { normalizeDirectProtocol, normalizeKernelProtocol } from "./bird-system-protocols.js";
import type { ConfigResourceFile, NodeConfigBundle } from "./config-bundle.js";
import { normalizeOspfDomain } from "./ospf.js";

export { locateStaticRouteDiagnostic } from "./bird-render-static.js";

export type NodeRenderInputs = Pick<Inventory,
  "peers" | "sessions" | "functions" | "filters" | "defines" | "rpki" | "staticProtocols" |
  "sourcePolicies" | "ospfDomains" | "directProtocols" | "kernelProtocols" | "pipeProtocols"
> & { node: ManagedNode; extension?: BirdExtension };

// The public positional API also accepts raw fixtures and historical data.
// Normalize these once before entering the validated inventory render path.
function normalizeRenderInputs(
  nodeInput: unknown,
  peerInputs: readonly unknown[],
  sessionInputs: readonly unknown[],
  functionInputs: readonly unknown[] = [],
  filterInputs: readonly unknown[] = [],
  defineInputs: readonly unknown[] = [],
  rpkiInputs: readonly unknown[] = [],
  staticInputs: readonly unknown[] = [],
  sourcePolicyInputs: readonly unknown[] = [],
  ospfInputs: readonly unknown[] = [],
  directInputs?: readonly unknown[],
  kernelInputs?: readonly unknown[],
  pipeInputs: readonly unknown[] = [],
): NodeRenderInputs {
  return {
    node: normalizeNode(nodeInput),
    peers: peerInputs.map(normalizePeer),
    sessions: sessionInputs.map(normalizeSession),
    functions: functionInputs.map(normalizePolicyFunction),
    filters: filterInputs.map(normalizePolicyFilter),
    defines: defineInputs.map(normalizeDefine),
    rpki: rpkiInputs.map(normalizeRPKISource),
    staticProtocols: staticInputs.map(normalizeStaticProtocol),
    sourcePolicies: sourcePolicyInputs.map(normalizeSourcePolicyEgress),
    ospfDomains: ospfInputs.map(normalizeOspfDomain),
    // Only explicit Direct/Kernel resources participate, including on legacy nodes.
    directProtocols: (directInputs ?? []).map(normalizeDirectProtocol),
    kernelProtocols: (kernelInputs ?? []).map(normalizeKernelProtocol),
    pipeProtocols: pipeInputs.map(normalizePipeProtocol),
  };
}

export function renderBirdConfig(...inputs: Parameters<typeof normalizeRenderInputs>): string {
  return renderNodeConfig(normalizeRenderInputs(...inputs));
}

export function renderNodeConfig(input: NodeRenderInputs): string {
  return render(input);
}

export function renderBirdConfigBundle(...inputs: Parameters<typeof normalizeRenderInputs>): NodeConfigBundle {
  return renderNodeBundle(normalizeRenderInputs(...inputs));
}

export function renderNodeBundle(input: NodeRenderInputs): NodeConfigBundle {
  const resources: ConfigResourceFile[] = [];
  return { main: render(input, resources), resources, removedResources: [] };
}

/** Compile a node in declaration order. The standalone API accepts normalized
 * records without assuming the caller has validated an entire topology. */
function render(input: NodeRenderInputs, resources?: ConfigResourceFile[]): string {
  const { node, peers, ospfDomains, extension } = input;
  assertValidation(!extension || extension.nodeId === node.id, "原生配置与节点不匹配");
  const applies = (item: NodeScopedResource) => resourceAppliesToNode(item, node.id);
  const active = (item: NodeScopedResource & { enabled: boolean }) => item.enabled && applies(item);
  const pipes = input.pipeProtocols.filter(applies);
  const kernels = input.kernelProtocols.filter(applies);
  const statics = input.staticProtocols.filter(applies);
  const sessions = input.sessions.filter((item) => item.enabled);
  const defines = input.defines.filter((item) => item.enabled);
  const functions = input.functions.filter((item) => item.enabled);
  const filters = input.filters.filter((item) => item.enabled);
  for (const resource of [...defines, ...functions, ...filters]) {
    assertValidation(applies(resource), `策略 ${resource.name} 对节点 ${node.name} 不可用`);
  }
  const bindings = policyBindings({ defines, functions, filters });
  const tables = new NodeRoutingTables(pipes, statics, kernels);
  tables.addSessions(sessions);
  const sources = input.sourcePolicies.filter(active);
  tables.addSourcePolicies(sources);

  let config = "# Generated by Birdbox Demo. Manual changes will be replaced.\n";
  if (node.deploymentMode === "legacy") {
    config += `router id ${node.routerId};\n\nprotocol device birdbox_device {\n}\n`;
  } else {
    config += "# This file is included by the system BIRD configuration.\n";
  }
  for (const [name, family] of tables.managed) config += `\n${family} table ${name};\n`;
  if (extension?.preamble) config += "\n# Birdbox native declarations\n" + extension.preamble + "\n";
  config += renderResources(node, bindings, input.rpki.filter(active), resources);
  config += renderNodeProtocols(input.directProtocols.filter(active), kernels, bindings);
  config += renderSourcePolicies(node, sources, bindings);
  config += renderPipes(pipes, bindings);

  const ospf = renderOspfForNode(node, ospfDomains, bindings);
  const routes = renderStaticProtocols(statics.filter((item) => item.enabled), bindings);
  const bgp = renderBgpForNode(node, peers, sessions, bindings);
  config += ospf.config;
  if (extension?.bfdBody || ospf.needsBfd || routes.needsBfd || bgp.needsBfd) {
    config += "\nprotocol bfd birdbox_bfd {\n" + (extension?.bfdBody ? extension.bfdBody + "\n" : "") + "}\n";
  }
  config += routes.config + bgp.config;
  if (extension?.epilogue) config += "\n# Birdbox native protocols\n" + extension.epilogue + "\n";
  return config;
}
