import { validateInventory, normalizeIbgpDomain, expandIbgpDomain } from "../src/bird.js";
import { restoreSecretPlaceholders } from "../src/inventory-redaction.js";

/** Build the full acceptance fixture without mutating the OSPF source or an optional saved snapshot. */
export function demoInventory(fixture: unknown, snapshot?: unknown) {
  const base = validateInventory(fixture);
  const policy = (formAction: string) => ({ mode: "form", formAction, steps: [], filterId: null });
  const hop = (address: string | null, iface = "eth1", extra = {}) => ({
    address,
    interface: iface,
    weight: 1,
    bfd: false,
    onlink: false,
    ...extra,
  });
  const route = (id: string, prefix: string, extra = {}) => ({
    id,
    prefix,
    type: "blackhole",
    enabled: true,
    ...extra,
  });
  const filters = [
    {
      id: "demo_static_filter",
      name: "demo_static_import",
      label: "Static · 接收并设置 Local Pref",
      nodeIds: ["core_a"],
      source: "filter demo_static_import { bgp_local_pref = 177; bgp_community.add((64512,17)); accept; }",
      enabled: true,
    },
  ];
  const defines = [
    ...base.defines,
    {
      id: "demo_static_prefixes",
      name: "demo_static_prefixes",
      label: "Static · 批量业务网段",
      nodeIds: ["core_a"],
      type: "cidr4",
      enabled: true,
      entries: ["198.19.1.0/24", "198.19.2.0/24", "198.19.3.0/24", "198.19.4.0/24"],
    },
  ];
  const examples = [
    {
      id: "demo_static4",
      nodeId: "core_a",
      name: "demo_static4",
      label: "IPv4 业务路由 · ECMP / 递归 / 黑洞",
      family: "ipv4",
      table: { name: "business4", source: "managed" },
      igpTable: "master4",
      checkLink: true,
      importPolicy: { mode: "custom", filterId: "demo_static_filter" },
      routes: [
        route("ecmp", "198.51.100.0/24", {
          type: "via",
          nextHops: [hop("10.10.0.12", "eth1", { weight: 2 }), hop("10.10.0.13", "eth2", { weight: 3 })],
        }),
        route("backup", "198.51.100.0/24", {
          filter: { operations: [{ type: "set", attribute: "preference", value: 100 }], custom: "" },
        }),
        route("recursive", "203.0.113.0/24", { type: "recursive", recursiveVia: "10.10.0.12" }),
        route("interface", "192.0.2.0/24", { type: "via", nextHops: [hop(null)] }),
        route("blackhole", "198.18.0.0/24"),
        route("onlink", "198.18.1.0/24", { type: "via", nextHops: [hop("10.10.0.99", "eth2", { onlink: true })] }),
        route("bfd", "198.18.2.0/24", { type: "via", nextHops: [hop("10.10.0.100", "eth2", { bfd: true })] }),
      ],
      enabled: true,
    },
    {
      id: "demo_static6",
      nodeId: "core_a",
      name: "demo_static6",
      label: "IPv6 业务路由 · Link-local / ECMP",
      family: "ipv6",
      table: { name: "business6", source: "managed" },
      igpTable: "master6",
      routes: [
        route("v6_ecmp", "2001:db8:100::/48", {
          type: "via",
          nextHops: [hop("fe80::12"), hop("fe80::13", "eth2", { weight: 2 })],
        }),
        route("v6_blackhole", "2001:db8:200::/48"),
        route("v6_prohibit", "2001:db8:300::/48", { type: "prohibit" }),
      ],
      enabled: true,
    },
    {
      id: "demo_static_define",
      nodeId: "core_a",
      name: "demo_static_define",
      label: "统一路由编辑 · Define + 直接添加",
      family: "ipv4",
      defineId: "demo_static_prefixes",
      action: { type: "via", nextHops: [hop("10.10.0.12")] },
      routeActions: {
        "198.19.1.0/24": {
          type: "via",
          nextHops: [hop("10.10.0.12", "eth1", { weight: 2 }), hop("10.10.0.13", "eth2", { weight: 3 })],
        },
        "198.19.2.0/24": { type: "recursive", recursiveVia: "10.10.0.12" },
        "198.19.3.0/24": { type: "via", nextHops: [hop(null)] },
        "198.19.4.0/24": { type: "blackhole", enabled: false },
      },
      routeFilters: {
        "198.19.1.0/24": {
          operations: [{ type: "set", attribute: "preference", value: 175 }],
          custom: "ospf_metric1 = 30;",
        },
      },
      routes: [route("manual", "198.19.100.0/24")],
      enabled: true,
    },
    {
      id: "demo_static_disabled",
      nodeId: "edge_c",
      name: "demo_static_disabled",
      label: "维护示例 · 已停用",
      family: "ipv4",
      routes: [route("maintenance", "198.18.99.0/24", { type: "unreachable" })],
      enabled: false,
    },
  ];
  // Enough varied resources to accept filtering and pagination without production nodes.
  const list = Array.from({ length: 28 }, (_, offset) => {
    const i = offset + 1,
      ipv6 = i % 4 === 0;
    return {
      id: `demo_list_static_${i}`,
      name: `demo_list_static_${i}`,
      label: `${["香港", "东京", "新加坡"][offset % 3]}业务网段 ${String(i).padStart(2, "0")}`,
      nodeId: ["core_a", "core_b", "edge_c"][offset % 3],
      family: ipv6 ? "ipv6" : "ipv4",
      enabled: i % 5 !== 0,
      routes: [route(`list_route_${i}`, ipv6 ? `2001:db8:${400 + i}::/48` : `198.20.${i}.0/24`)],
    };
  });
  const pipeProtocols = ["4", "6"].map((n) => ({
    id: `demo_pipe${n}`,
    name: `demo_pipe${n}`,
    label: `IPv${n} 业务表 → 主表（单向）`,
    nodeIds: ["core_a"],
    family: n === "4" ? "ipv4" : "ipv6",
    table: { name: `business${n}`, source: "existing" },
    peerTable: { name: `master${n}`, source: "existing" },
    importPolicy: policy("none"),
    exportPolicy: policy("all"),
    enabled: true,
  }));
  // Optional local snapshot preserves acceptance edits when restarting the demo.
  const seed = { ...base, defines, filters, staticProtocols: [...examples, ...list], pipeProtocols };
  let inventory = validateInventory(snapshot === undefined ? seed : restoreSecretPlaceholders(snapshot, seed));
  const defineSamples = [
    {
      id: "demo_define_preference",
      name: "DEMO_LOCAL_PREF",
      label: "策略常量 · Local Preference",
      nodeIds: null,
      type: "expression",
      value: "150",
      enabled: true,
    },
    {
      id: "demo_define_irr_snapshot",
      name: "DEMO_IRR_SNAPSHOT",
      label: "IRR 快照 · 同步异常示例（已停用）",
      nodeIds: ["core_a"],
      type: "cidr4",
      enabled: false,
      entries: ["198.18.200.0/24", "198.18.201.0/24"],
      entrySource: {
        kind: "irr-as-set",
        asSet: "AS-EXAMPLE",
        server: "rr.example",
        databases: [],
        refreshIntervalSeconds: 86400,
        prefixLimit: 10000,
        allowMoreSpecific: false,
      },
      sync: {
        status: "error",
        lastSuccessAt: "2026-10-18T00:00:00.000Z",
        error: "示例数据：同步异常时保留旧快照；此资源已停用，不进行自动刷新。",
      },
    },
  ];
  inventory = validateInventory({
    ...inventory,
    defines: [
      ...inventory.defines,
      ...defineSamples.filter((sample) => !inventory.defines.some((existing) => existing.id === sample.id)),
    ],
  });
  const sourceSamples = [
    {
      id: "demo_source_business",
      label: "源地址出口 · 多组 / 内部路由",
      nodeIds: ["core_a"],
      groups: [
        {
          id: "demo_source_primary",
          egressAddress: "10.10.0.12",
          sources: ["198.18.210.0/24"],
          kernelTable: 51000,
          ruleSlot: 0,
        },
        {
          id: "demo_source_backup",
          egressAddress: "10.10.0.13",
          sources: ["198.18.211.0/24"],
          kernelTable: 51001,
          ruleSlot: 1,
        },
      ],
      rulePriorityBase: 10000,
      copyInternalRoutes: true,
      internalDefineIds: ["demo_static_prefixes"],
      enabled: true,
    },
  ];
  inventory = validateInventory({
    ...inventory,
    sourcePolicies: [
      ...inventory.sourcePolicies,
      ...sourceSamples.filter((sample) => !inventory.sourcePolicies.some((existing) => existing.id === sample.id)),
    ],
  });
  const configuredPeers = [
    {
      id: "demo_ebgp_peer_a",
      nodeId: "core_a",
      name: "上联示例 · 双栈正常",
      address: "10.10.0.99",
      asn: 64513,
      port: 179,
    },
    {
      id: "demo_ebgp_peer_b",
      nodeId: "core_b",
      name: "备用上联 · 未建立",
      address: "10.10.0.98",
      asn: 64514,
      port: 179,
    },
  ];
  // Keep an IPv6 endpoint free for trying the new-session flow without editing a live example.
  const ebgpPeers = [
    ...configuredPeers,
    { id: "demo_ebgp_v6", nodeId: "core_a", name: "IPv6 互联", address: "2001:db8:1::99", asn: 64516, port: 179 },
  ];
  inventory = validateInventory({
    ...inventory,
    peers: [...inventory.peers, ...ebgpPeers.filter((p) => !inventory.peers.some((existing) => existing.id === p.id))],
    sessions: [
      ...inventory.sessions,
      ...configuredPeers
        .map((p, i) => ({
          id: `demo_ebgp_session_${i}`,
          peerId: p.id,
          nodeId: p.nodeId,
          protocolName: `demo_ebgp_${i}`,
          localAddress: i === 0 ? "10.10.0.11" : "10.10.0.12",
          localAsn: 64512,
          localPort: 179,
          enabled: true,
        }))
        .filter((s) => !inventory.sessions.some((existing) => existing.id === s.id)),
    ],
  });
  if (!inventory.ibgpDomains.some((domain) => domain.id === "demo_ibgp_core")) {
    const domain = normalizeIbgpDomain({
      id: "demo_ibgp_core",
      name: "核心互联 · 双端独立配置",
      asn: 64512,
      members: [
        { nodeId: "core_a", address: "10.10.0.11" },
        { nodeId: "core_b", address: "10.10.0.12" },
      ],
      adjacencies: [
        {
          id: "demo_ibgp_pair",
          leftNodeId: "core_a",
          rightNodeId: "core_b",
          leftSessionId: "demo_ibgp_left",
          rightSessionId: "demo_ibgp_right",
        },
      ],
      layout: { core_a: { x: 36, y: 40 }, core_b: { x: 226, y: 40 } },
    });
    const expanded = expandIbgpDomain(domain, inventory.nodes);
    expanded.sessions[0]!.bgp.rrClient = true;
    expanded.sessions[0]!.bgp.rrClusterId = "192.0.2.11";
    inventory = validateInventory({
      ...inventory,
      ibgpDomains: [...inventory.ibgpDomains, domain],
      peers: [...inventory.peers, ...expanded.peers],
      sessions: [...inventory.sessions, ...expanded.sessions],
    });
  }
  const directSamples = [
    {
      id: "demo_direct_lan",
      label: "直连网段 · 双栈接口学习",
      name: "demo_direct_lan",
      nodeId: "core_a",
      interfaces: ["eth1", "eth2"],
      ipv4: true,
      ipv6: true,
      checkLink: true,
      enabled: true,
    },
  ];
  const kernelSamples = [
    {
      id: "demo_kernel_business",
      label: "Linux 同步 · 双栈独立导出",
      name: "demo_kernel_business",
      nodeIds: ["core_a", "core_b"],
      ipv4: true,
      ipv6: true,
      table: 120,
      scanTime: 30,
      learn: false,
      metric: 100,
      mergePaths: 8,
      gracefulRestart: true,
      persist: true,
      importPolicy: policy("none"),
      exportPolicies: {
        ipv4: { mode: "krt_prefsrc", prefSrc: "10.10.0.11", policy: policy("all") },
        ipv6: { mode: "visual", prefSrc: null, policy: policy("all") },
      },
      enabled: true,
    },
  ];
  inventory = validateInventory({
    ...inventory,
    directProtocols: [
      ...inventory.directProtocols,
      ...directSamples.filter((sample) => !inventory.directProtocols.some((existing) => existing.id === sample.id)),
    ],
    kernelProtocols: [
      ...inventory.kernelProtocols,
      ...kernelSamples.filter((sample) => !inventory.kernelProtocols.some((existing) => existing.id === sample.id)),
    ],
  });
  const rpkiSamples = [
    {
      id: "demo_rpki_rtr",
      name: "demo_rpki_rtr",
      label: "RPKI-RTR · 双栈缓存与异常连接",
      nodeIds: ["core_a", "core_b"],
      sourceType: "server",
      roa4Table: "DEMO_RTR4",
      roa6Table: "DEMO_RTR6",
      remote: "192.0.2.100",
      port: 323,
      minVersion: 1,
      maxVersion: 1,
      enabled: true,
    },
    {
      id: "demo_rpki_file",
      name: "demo_rpki_file",
      label: "本地 ROA · 文件与双栈表",
      nodeIds: ["core_a"],
      sourceType: "file",
      roa4Table: "DEMO_FILE4",
      roa6Table: "DEMO_FILE6",
      file4: "/etc/bird/demo-roa4.conf",
      file6: "/etc/bird/demo-roa6.conf",
      enabled: true,
    },
    {
      id: "demo_rpki_disabled",
      name: "demo_rpki_disabled",
      label: "RPKI · 维护停用示例",
      nodeIds: ["edge_c"],
      sourceType: "server",
      roa4Table: "DEMO_MAINT4",
      remote: "192.0.2.101",
      enabled: false,
    },
  ];
  inventory = validateInventory({
    ...inventory,
    rpki: [
      ...inventory.rpki,
      ...rpkiSamples.filter((sample) => !inventory.rpki.some((existing) => existing.id === sample.id)),
    ],
  });
  return inventory;
}
