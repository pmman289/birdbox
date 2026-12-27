import { BlockList } from "node:net";
import { DemoBird } from "./demo-bird.js";
import { diagnosisTarget, prefixMembership } from "../packages/contracts/src/prefix-lookup.js";
import type {
  AddressFamily,
  BgpSession,
  Inventory,
  StaticProtocol,
  StaticRouteAction,
  StaticRouteForwarding,
} from "../packages/contracts/src/inventory.js";
import { AgentBroker, type AgentBrokerOptions } from "../src/agent-broker.js";
import { ospfProtocolName } from "../src/ospf.js";
import { sourcePolicyManagedRulesForNode, sourcePolicyNames, sourcePolicyForNode } from "../src/bird-source-policy.js";
import type { InventoryStore } from "../src/store.js";

const interfaces: Record<string, string[]> = {
  core_a: ["lo", "eth1", "eth2", "lab_eth1"],
  core_b: ["lo", "eth1", "eth2", "eth3", "lab_eth1", "lab_eth2"],
  edge_c: ["lo", "wan0", "lab_wan0"],
};

function nodeInterfaces(nodeId: string) {
  return interfaces[nodeId] ?? ["lo"];
}

function staticTable(resource: StaticProtocol) {
  return resource.table?.name ?? (resource.family === "ipv4" ? "master4" : "master6");
}

function forwarding(action: StaticRouteAction): StaticRouteForwarding {
  if (typeof action !== "string") return action;
  const type = action.startsWith("via ")
    ? "via"
    : action === "reject" || action === "unreachable"
      ? "unreachable"
      : action === "prohibit"
        ? "prohibit"
        : "blackhole";
  const nextHops =
    type === "via" ? [{ address: action.slice(4), interface: "eth1", weight: 1, bfd: false, onlink: false }] : [];
  return { type, nextHops, recursiveVia: null, enabled: true };
}

function routes(nodeId: string, v3: boolean, protocol: string): string {
  const prefix = v3 ? "2001:db8:10::/48" : "198.51.100.0/24";
  const next = nodeId === "core_a" ? "10.10.0.12" : "10.10.0.13";
  const iface = nodeId === "core_a" ? "eth1" : "eth2";
  return `${prefix} unicast [${protocol} 12:00:00] * I 150\n\t${nodeId === "edge_c" ? "dev wan0" : `via ${v3 ? "fe80::12" : next} on ${iface}`}`;
}

// Read one committed snapshot per request. A second demo instance may own
// different routes and interfaces for the very same fixture node IDs.
function runtime(inventory: Inventory) {
  function ospfRuntime(nodeId: string, params: Record<string, unknown>): string {
    const domain = inventory.ospfDomains.find((d) => ospfProtocolName(d, "ospfv2") === params.v2);
    const config = domain?.nodeConfigs.find((c) => c.nodeId === nodeId);
    const v2Enabled = Boolean(config?.enabled && config.versions.includes("ospfv2"));
    const v3Enabled = Boolean(config?.enabled && config.versions.includes("ospfv3"));
    const peer = nodeId === "core_a" ? "192.0.2.12" : "192.0.2.11";
    const state = nodeId === "edge_c" ? "Init" : "Full/PtP";
    const neighbor = [
      v2Enabled
        ? `${params.v2}:\nRouter ID Pri State DTime Interface Router IP\n${peer} 1 ${state} 31.5 ${nodeId === "edge_c" ? "wan0" : "eth1"} 10.10.0.12`
        : "",
      v3Enabled
        ? `${params.v3}:\nRouter ID Pri State DTime Interface Router IP\n${peer} 1 Full/PtP 30 eth1 fe80::12`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return [
      neighbor,
      "---BIRDBOX-OSPF-V2-COUNT---",
      v2Enabled ? "1 of 1 routes for 1 networks" : "CF_SYM_UNDEFINED",
      "---BIRDBOX-OSPF-V2-ROUTES---",
      v2Enabled ? routes(nodeId, false, String(params.v2)) : "",
      "---BIRDBOX-OSPF-V3-COUNT---",
      v3Enabled ? "1 of 1 routes for 1 networks" : "CF_SYM_UNDEFINED",
      "---BIRDBOX-OSPF-V3-ROUTES---",
      v3Enabled ? routes(nodeId, true, String(params.v3)) : "",
      "---BIRDBOX-OSPF-INTERFACES---",
      nodeInterfaces(nodeId).join("\n"),
      "---BIRDBOX-OSPF-STATUS---",
      `neighbors=0\nv2count=${v2Enabled ? 0 : 1}\nv2routes=${v2Enabled ? 0 : 1}\nv3count=${v3Enabled ? 0 : 1}\nv3routes=${v3Enabled ? 0 : 1}\ninterfaces=0`,
    ].join("\n");
  }
  function sourceGroups(nodeId: string) {
    const node = inventory.nodes.find((n) => n.id === nodeId)!;
    return inventory.sourcePolicies
      .filter((r) => r.enabled && (!r.nodeIds || r.nodeIds.includes(nodeId)))
      .flatMap((resource) =>
        (sourcePolicyForNode(resource, node)?.groups ?? []).map((group) => ({
          resource,
          group,
          names: sourcePolicyNames(resource, group),
        })),
      );
  }
  function sourceKernelRoutes(item: ReturnType<typeof sourceGroups>[number]) {
    return [
      { dst: "default", gateway: item.group.egressAddress, dev: "eth1" },
      ...(item.resource.copyInternalRoutes
        ? item.resource.internalDefineIds.flatMap((id) => {
            const define = inventory.defines.find((d) => d.id === id);
            return define && define.type !== "expression"
              ? define.entries
                  .filter((prefix) => /^[0-9.]+\/\d+$/.test(prefix))
                  .map((dst) => ({ dst, type: "blackhole" }))
              : [];
          })
        : []),
    ];
  }
  function protocolDetails(nodeId: string, name: string, includeOspfState = false): string {
    for (const domain of inventory.ospfDomains) {
      const config = domain.nodeConfigs.find((c) => c.nodeId === nodeId);
      if (!config?.enabled) continue;
      const version = config.versions.find((v) => ospfProtocolName(domain, v) === name);
      if (!version) continue;
      const links = domain.links.filter((l) => l.fromNodeId === nodeId || l.toNodeId === nodeId);
      const areaIds = [...new Set([...links.map((l) => l.area), ...Object.keys(config.areaOptions ?? {})])];
      const areas = areaIds
        .map((area) => {
          const options = config.areaOptions?.[area],
            count = links.filter((l) => l.area === area).length;
          const neighbors = nodeId === "edge_c" ? 0 : count;
          return ` Area: ${area}\n  Stub: ${options?.stub ? "Yes" : "No"}\n  NSSA: ${options?.nssa ? "Yes" : "No"}\n  Number of interfaces: ${count}\n  Number of neighbors: ${neighbors}\n  Number of adjacent neighbors: ${neighbors}`;
        })
        .join("\n");
      return `1002-${name} OSPF ${version === "ospfv2" ? "master4" : "master6"} up 12:00 Running\n  Router ID: ${config.routerId}${includeOspfState ? `\n---BIRDBOX-OSPF-STATE---\nstatus=0\n${name}:\nNumber of areas: ${areaIds.length}\n${areas}` : ""}`;
    }
    const bgp = inventory.sessions.find((s) => s.enabled && s.nodeId === nodeId && s.protocolName === name);
    if (bgp) {
      const peer = inventory.peers.find((p) => p.id === bgp.peerId)!;
      const established = bgp.managedBy?.kind === "ibgp-domain" || nodeId !== "core_b";
      return `1002-${name} BGP --- ${established ? "up" : "start"} 12:00 ${established ? "Established" : "Active"}\n1006-  BGP state: ${established ? "Established" : "Active"}\n    Neighbor address: ${peer.address}\n    Neighbor AS: ${peer.asn}\n    Local AS: ${bgp.localAsn}\n${(
        ["ipv4", "ipv6"] as const
      )
        .filter((f) => bgp.channels[f].enabled)
        .map(f => {
          const table = bgp.channels[f].table ?? (f === "ipv4" ? "master4" : "master6");
          const exports = established ? exportRoutes(bgp, f) : "";
          const count = exports === null ? "" : `\n    Routes: ${established ? 1 : 0} imported, ${routeCount(exports)} exported`;
          return `  Channel ${f}\n    State: ${established ? "UP" : "DOWN"}\n    Table: ${table}${count}`;
        })
        .join("\n")}`;
    }
    const rpki = inventory.rpki.find(
      (p) =>
        p.enabled &&
        (!p.nodeIds || p.nodeIds.includes(nodeId)) &&
        (p.sourceType === "server"
          ? p.name === name
          : [p.roa4Table ? p.name + "_v4" : "", p.roa6Table ? p.name + "_v6" : ""].includes(name)),
    );
    if (rpki) {
      const failed = rpki.sourceType === "server" && nodeId === "core_b";
      const channels = [
        rpki.roa4Table && (rpki.sourceType === "server" || name.endsWith("_v4")) ? ["roa4", rpki.roa4Table] : null,
        rpki.roa6Table && (rpki.sourceType === "server" || name.endsWith("_v6")) ? ["roa6", rpki.roa6Table] : null,
      ].filter((entry): entry is string[] => entry !== null);
      return `1002-${name} ${rpki.sourceType === "server" ? "RPKI" : "Static"} --- ${failed ? "start" : "up"} 12:00\n${rpki.sourceType === "server" ? `1006-  Status: ${failed ? "Transport-Error" : "Established"}\n` : ""}${channels.map(([channel, table]) => `  Channel ${channel}\n    State: ${failed ? "DOWN" : "UP"}\n    Table: ${table}\n    Routes: 1 imported, 0 exported`).join("\n")}`;
    }
    const item = inventory.staticProtocols.find((s) => s.nodeId === nodeId && s.name === name);
    if (item?.enabled)
      return `1002-${name} Static ${staticTable(item)} up 12:00\n1006-  Channel ${item.family}\n    Table: ${staticTable(item)}\n    Routes: ${routeCount(staticRoutes(nodeId, { table: staticTable(item), protocolName: name }))} imported, 0 exported`;
    const pipe = inventory.pipeProtocols.find((p) => p.name === name && (!p.nodeIds || p.nodeIds.includes(nodeId)));
    if (pipe?.enabled) {
      const count = (table: string) => routeCount(staticRoutes(nodeId, { table, localOnly: true }));
      return `1002-${name} Pipe --- up 12:00\n1006-  Channel main\n    Table: ${pipe.table.name}\n    Peer table: ${pipe.peerTable.name}\n    Routes: ${pipe.importPolicy.formAction === "none" ? 0 : count(pipe.peerTable.name)} imported, ${pipe.exportPolicy.formAction === "none" ? 0 : count(pipe.table.name)} exported`;
    }
    const direct = inventory.directProtocols.find((p) => p.enabled && p.nodeId === nodeId && p.name === name);
    if (direct)
      return `1002-${name} Direct --- up 12:00\n1006-  Channel ipv4\n    Table: master4\n    Routes: 2 imported, 0 exported\n1006-  Channel ipv6\n    Table: master6\n    Routes: 1 imported, 0 exported`;
    const kernel = inventory.kernelProtocols.find(
      (p) =>
        p.enabled &&
        (!p.nodeIds || p.nodeIds.includes(nodeId)) &&
        (p.ipv4 && p.ipv6 ? [p.name + "4", p.name + "6"].includes(name) : p.name === name),
    );
    if (kernel) {
      const family =
        kernel.ipv4 && kernel.ipv6 ? (name === kernel.name + "6" ? "ipv6" : "ipv4") : kernel.ipv6 ? "ipv6" : "ipv4";
      const table = kernel.tables?.[family]?.name ?? (family === "ipv6" ? "master6" : "master4");
      const count = routeCount(systemRoutes(nodeId, { table, protocolName: name, direction: "export" }) ?? "");
      return `1002-${name} Kernel ${table} up 12:00\n1006-  Channel ${family}\n    Table: ${table}\n    Routes: 0 imported, ${count} exported`;
    }
    const source = sourceGroups(nodeId).find((item) =>
      [item.names.staticProtocol, item.names.kernelProtocol, item.names.pipe].includes(name),
    );
    if (source) {
      const kind =
        name === source.names.staticProtocol ? "Static" : name === source.names.kernelProtocol ? "Kernel" : "Pipe";
      return `1002-${name} ${kind} ${source.names.table} up 12:00\n1006-  Channel ipv4\n    Table: ${source.names.table}\n    Routes: 1 imported, 1 exported`;
    }
    return "8003 No such protocol";
  }
  function routeCount(output: string): number {
    return (output.match(/^\S+\/\d+ /gm) ?? []).length;
  }
  function matchesTarget(prefix: string, target: unknown): boolean {
    if (!target || prefix === target) return true;
    const [network, bits] = prefix.split("/");
    const family = network!.includes(":") ? "ipv6" : "ipv4";
    try {
      const list = new BlockList();
      list.addSubnet(network!, Number(bits), family);
      return list.check(String(target), family);
    } catch {
      return false;
    }
  }
  function systemRoutes(nodeId: string, params: Record<string, unknown>): string | null {
    const name = String(params.protocolName ?? "");
    const direct = inventory.directProtocols.find((p) => p.enabled && p.nodeId === nodeId && p.name === name);
    const kernel = inventory.kernelProtocols.find(
      (p) =>
        p.enabled &&
        (!p.nodeIds || p.nodeIds.includes(nodeId)) &&
        (p.ipv4 && p.ipv6 ? [p.name + "4", p.name + "6"].includes(name) : p.name === name),
    );
    if (!direct && !kernel) return null;
    if (kernel) {
      if (params.direction === "import") return "";
      const family = kernel.ipv6 && (!kernel.ipv4 || name === kernel.name + "6") ? "ipv6" : "ipv4";
      const entry = kernel.exportPolicies?.[family];
      if (entry?.mode !== "krt_prefsrc" && (entry?.policy ?? kernel.exportPolicy).formAction === "none") return "";
      // Use one table snapshot for both counters and detail. The demo
      // doesn't execute arbitrary BIRD filters.
      return staticRoutes(nodeId, { table: params.table, target: params.target });
    }
    const prefixes = params.table === "master6" ? ["2001:db8:10::/64"] : ["10.10.0.0/24", "192.0.2.0/24"];
    return prefixes
      .filter((prefix) => matchesTarget(prefix, params.target))
      .map((prefix) => `${prefix} dev eth1 [${name} 12:00:00] * (240)\n    Type: device univ`)
      .join("\n");
  }
  // Show only the demo's static candidates. A saved prefix list alone
  // does not originate a route, and arbitrary BIRD code is never executed.
  function exportRoutes(session: BgpSession, family: AddressFamily, target?: unknown, view = "export"): string | null {
    const channel = session.channels[family];
    const policy = channel.exportPolicy;
    if (!channel.enabled || (session.nodeId === "core_b" && !session.managedBy)) return "";
    const table = channel.table ?? (family === "ipv4" ? "master4" : "master6");
    // In the demo the candidate set consists of local static prefixes.
    // There is no asynchronous convergence or separate export history.
    if (view === "preexport") return staticRoutes(session.nodeId, { table, target });
    if (policy.mode === "custom" || policy.steps.some(step => step.type === "function")) return null;
    const denied = view === "noexport";
    if (policy.formAction === "none") return denied ? staticRoutes(session.nodeId, { table, target }) : "";
    const define = inventory.defines.find(d => d.id === channel.exportDefineId);
    if (policy.formAction === "cidr" && (!define?.enabled || define.type === "expression")) return null;
    const rules = policy.formAction === "cidr" && define && define.type !== "expression" ? define.entries : null;
    // Static and export often share the same Define. Avoid re-reading the
    // entire list for every generated route when it contains many exact CIDRs.
    const exact = new Set<string>(), ranges: string[] = [];
    for (const rule of rules ?? []) {
      if (/[+}-]$/.test(rule)) ranges.push(rule);
      else {
        const prefix = diagnosisTarget(rule)?.prefix;
        if (!prefix) return null;
        exact.add(prefix);
      }
    }
    const seen = new Set<string>();
    return staticRoutes(session.nodeId, { table, target }, prefix => {
      if (seen.has(prefix)) return false;
      seen.add(prefix);
      const accepted = !rules || exact.has(prefix) || exact.has(diagnosisTarget(prefix)?.prefix ?? "")
        || (ranges.length > 0 && prefixMembership(prefix, ranges).status === "match");
      return denied ? !accepted : accepted;
    });
  }
  function staticRoutes(nodeId: string, params: Record<string, unknown>, allow?: (prefix: string) => boolean): string {
    const table = String(params.table ?? "master4");
    const protocol = params.protocolName;
    const sources = inventory.staticProtocols.filter(
      (s) =>
        s.nodeId === nodeId &&
        s.enabled &&
        (!protocol || s.name === protocol) &&
        (staticTable(s) === table ||
          !params.localOnly && inventory.pipeProtocols.some(
            (p) =>
              p.enabled &&
              (!p.nodeIds || p.nodeIds.includes(nodeId)) &&
              ((p.table.name === staticTable(s) && p.peerTable.name === table && p.exportPolicy.formAction !== "none") ||
               (p.peerTable.name === staticTable(s) && p.table.name === table && p.importPolicy.formAction !== "none")),
          )),
    );
    const blocks = sources.flatMap((s) => {
      const define = inventory.defines.find((d) => d.id === s.defineId);
      const prefixes = define && define.enabled && define.type !== "expression" ? define.entries : [];
      const generated = prefixes
        .filter((prefix) => /^[0-9a-f:.]+\/\d+$/i.test(prefix))
        .map((prefix, i) => {
          const action = s.routeActions[prefix] ?? s.action ?? "blackhole";
          return {
            id: `define_${i}`,
            prefix,
            ...forwarding(action),
            filter: s.routeFilters[prefix] ?? { operations: [], custom: "" },
          };
        });
      const entries = [...generated, ...(s.routes ?? [])];
      return entries
        .filter((r) => r.enabled && !r.nextHops.some((h) => h.bfd))
        .filter((r) => matchesTarget(r.prefix, params.target) && (!allow || allow(r.prefix)))
        .map((r) => {
          const kind = r.type === "via" || r.type === "recursive" ? "unicast" : r.type;
          const hops = r.nextHops
            .map((h) =>
              h.address
                ? `    via ${h.address} on ${h.interface ?? "eth1"} weight ${h.weight}`
                : `    dev ${h.interface}`,
            )
            .join("\n");
          const recursive = r.recursiveVia ? `    via ${r.recursiveVia} on eth1` : "";
          const preference = r.filter.operations.find((op) => op.type === "set" && op.attribute === "preference");
          return `${r.prefix} ${kind} [${s.name} 12:00:00] * (${preference?.type === "set" ? preference.value : 200})\n${hops || recursive}\n    Type: static univ${s.id === "demo_static4" ? "\n    BGP.local_pref: 177\n    BGP.community: (64512,17)" : ""}`;
        });
    });
    return `Table ${table}:\n${blocks.join("\n")}`;
  }
  return { ospfRuntime, protocolDetails, sourceGroups, sourceKernelRoutes, matchesTarget, systemRoutes, staticRoutes, exportRoutes };
}

export class DemoAgentBroker extends AgentBroker {
  readonly #nodes: Map<string, DemoBird>;
  readonly #systemRules = new Map<string, unknown[]>();

  constructor(
    options: AgentBrokerOptions,
    private readonly store: InventoryStore,
    seed: Inventory,
  ) {
    super(options);
    this.#nodes = new Map(seed.nodes.map(node => [node.id, new DemoBird(seed, node)]));
  }

  override dispatch: AgentBroker["dispatch"] = async (nodeId, method, params = {}, _timeout, options) => {
    options?.signal?.throwIfAborted();
    const inventory = await this.store.read();
    const {
      ospfRuntime,
      protocolDetails,
      sourceGroups,
      sourceKernelRoutes,
      matchesTarget,
      systemRoutes,
      staticRoutes,
      exportRoutes,
    } = runtime(inventory);
    const result = (stdout: string, ok = true, stderr = "") => ({ taskId: "demo", nodeId, ok, stdout, stderr });
    const simulated = this.#nodes.get(nodeId);
    const router = inventory.nodes.find(node => node.id === nodeId);
    if (!simulated || !router) return result("", false, "Demo 只支持预置的模拟节点");
    if (method === "bird.repair") {
      if (simulated.running) return result("", false, "离线修复需要先确认绑定的 BIRD 服务已停止");
      if (params.phase === "apply") simulated.apply(params);
      else if (params.phase === "rollback") simulated.rollback();
      else if (params.phase !== "stage") return result("", false, "无效阶段");
      return { ...result("Demo · 离线修复（模拟）"), result: { rollbackPrepared: params.deploymentId } };
    }
    if (method === "bird.compare") return result(simulated.compare(params));
    if (method === "bird.query" || method === "bird.control") return simulated.run(router, params, {
      details: name => protocolDetails(nodeId, name), interfaces: nodeInterfaces(nodeId),
      routes: input => this.dispatch(nodeId, "bird.routes", input, _timeout, options),
    });
    if (!simulated.running && ["bird.inspect", "bird.protocol", "bird.routes", "bird.ospf"].includes(method))
      return result("", false, "模拟 BIRD 服务已停止");
    if (method === "system.interfaces") return result(nodeInterfaces(nodeId).join("\n"));
    if (method === "bird.inspect")
      return result(
        `BIRD version 2.19.2\n---BIRDBOX---\n${inventory.sessions
          .filter((s) => s.nodeId === nodeId && s.enabled)
          .map((s) => simulated.protocol(s.protocolName, protocolDetails(nodeId, s.protocolName)))
          .join("\n")}\n---BIRDBOX-STATUS---\nversion=0\nprotocols=0`,
      );
    if (method === "bird.ospf") return result(ospfRuntime(nodeId, params));
    if (method === "bird.protocol") {
      const name = String(params.protocolName ?? "");
      return result(simulated.protocol(name, protocolDetails(nodeId, name, params.ospfState === true)));
    }
    if (method === "network.ip_rules.inspect") {
      const node = inventory.nodes.find((n) => n.id === nodeId)!;
      const rules = (this.#systemRules.get(nodeId) ??
        sourcePolicyManagedRulesForNode(
          inventory.sourcePolicies.filter((r) => r.enabled && (!r.nodeIds || r.nodeIds.includes(nodeId))),
          node,
        )) as Array<{ priority: number }>;
      const groups = sourceGroups(nodeId),
        priorities = params.priorities as number[];
      return result(
        JSON.stringify({
          rules: rules.filter((r) => priorities.includes(r.priority)),
          rawRules: rules.filter((r) => priorities.includes(r.priority)),
          persistence: { state: "ready", error: null },
          tables: (params.tables as number[]).map((table) => ({
            table,
            routes: groups.filter((item) => item.group.kernelTable === table).flatMap(sourceKernelRoutes),
            truncated: false,
            error: null,
          })),
        }),
      );
    }
    if (method === "bird.routes") {
      const source = sourceGroups(nodeId).find((item) => item.names.table === params.table);
      if (source)
        return result(
          `Table ${params.table}:\n${sourceKernelRoutes(source)
            .filter((r) => matchesTarget(r.dst === "default" ? "0.0.0.0/0" : r.dst, params.target))
            .map(
              (r) =>
                `${r.dst === "default" ? "0.0.0.0/0" : r.dst} ${"gateway" in r ? `via ${r.gateway} on eth1` : "blackhole"} [${source.names.staticProtocol} 12:00] * (200)\n    Type: static univ`,
            )
            .join("\n")}`,
        );
      const bgp = inventory.sessions.find(
        (s) => s.enabled && s.nodeId === nodeId && s.protocolName === params.protocolName,
      );
      if (bgp) {
        const peer = inventory.peers.find((p) => p.id === bgp.peerId)!;
        const v6 = params.table === (bgp.channels.ipv6.table ?? "master6");
        if (["export", "exported", "preexport", "noexport"].includes(String(params.direction))) {
          const output = exportRoutes(bgp, v6 ? "ipv6" : "ipv4", params.target, String(params.direction));
          return output === null ? result("", false, "模拟环境不执行 Function 或自定义 Filter，导出结果未知。") : result(output);
        }
        return result(
          (nodeId === "core_b" && !bgp.managedBy) || !matchesTarget(v6 ? "2001:db8:10::/48" : "198.51.100.0/24", params.target)
            ? ""
            : `${v6 ? "2001:db8:10::/48" : "198.51.100.0/24"} unicast [${bgp.protocolName} 12:00] * (100) [AS${peer.asn}i]\n    via ${v6 ? "fe80::99" : peer.address} on eth1\n    Type: BGP univ\n    BGP.origin: IGP\n    BGP.as_path: ${peer.asn}`,
        );
      }
      const rpki = inventory.rpki.find(
        (p) =>
          p.enabled &&
          (!p.nodeIds || p.nodeIds.includes(nodeId)) &&
          [p.roa4Table, p.roa6Table].includes(String(params.table)),
      );
      if (rpki) {
        const v6 = params.table === rpki.roa6Table;
        return result(
          `Table ${params.table}:\n${v6 ? "2001:db8::/32-48 AS64513" : "203.0.113.0/24-28 AS64512"} [${rpki.sourceType === "server" ? rpki.name : `${rpki.name}_v${v6 ? 6 : 4}`} 12:00] * (100)`,
        );
      }

      if (String(params.protocolName ?? "").includes("ospf"))
        return result(routes(nodeId, params.table === "master6", String(params.protocolName)));
      return result(systemRoutes(nodeId, params) ?? staticRoutes(nodeId, params));
    }
    if (simulated.pending && ((method === "bird.stage" && params.deploymentId) || method === "bird.apply"))
      return result("", false, "BIRD 正在等待重载确认，请先确认或撤销运行配置");
    if (method === "bird.stage") return result("Demo: 配置结构预检通过（模拟 BIRD 语法检查）");
    if (method === "network.ip_rules") {
      if (!Array.isArray(params.rules) || !Array.isArray(params.removeRules))
        return result("", false, "Demo: 系统规则参数必须是数组");
      this.#systemRules.set(nodeId, structuredClone(params.rules));
      return result("Demo: 已模拟同步系统规则，未执行系统命令");
    }
    if (method === "bird.apply") {
      await new Promise((resolve) => setTimeout(resolve, 300));
      simulated.apply(params);
      return result("Demo: 已应用到内存中的模拟节点");
    }
    if (method === "bird.rollback") {
      simulated.rollback();
      return result("Demo: 模拟回滚成功");
    }
    if (method === "bird.access" || method === "bird.protocol_state") return result("Demo: ready");
    return result("", false, `Demo 未模拟 ${method}`);
  };
}
