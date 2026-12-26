import { chromium } from "@playwright/test";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const baseURL = process.env.BIRDBOX_SCREENSHOT_URL ?? "http://birdbox.localhost";
const outputDir = new URL("../docs/images/", import.meta.url);
await fs.mkdir(outputDir, { recursive: true });

const nodes = [
  { id: "demo-edge", kind: "managed-node", name: "香港边缘节点", transport: "agent", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "managed", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "198.51.100.10", igpAddress: "10.10.0.10", listenPort: 179, directProtocol: { enabled: true, name: "direct_hk", ipv4: true, ipv6: true, interfaces: ["eth0", "wg0"] }, kernelProtocol: { enabled: true, name: "kernel_hk", ipv4: true, ipv6: true, import: "none", export: "all", table: null, scanTime: 20, persist: false } },
  { id: "demo-tokyo", kind: "managed-node", name: "东京出口节点", transport: "agent", sshHost: null, sshPort: null, sshUser: null, sshIdentity: "managed", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "198.51.100.20", igpAddress: "10.10.0.20", listenPort: 179, directProtocol: { enabled: true, name: "direct_tokyo", ipv4: true, ipv6: false, interfaces: ["eth0"] }, kernelProtocol: { enabled: true, name: "kernel_tokyo", ipv4: true, ipv6: false, import: "none", export: "all", table: 200, scanTime: 20, persist: false } },
  { id: "demo-singapore", kind: "managed-node", name: "新加坡核心节点", transport: "ssh", sshHost: "sg.example.net", sshPort: 2222, sshUser: "birdbox", sshIdentity: "managed", deploymentMode: "include", mainConfigPath: "/etc/bird/bird.conf", generatedConfigPath: "/var/lib/birdbox/generated.conf", socketPath: "/run/bird/bird.ctl", routerId: "198.51.100.30", igpAddress: "10.10.0.30", listenPort: 179, directProtocol: { enabled: true, name: "direct_sg", ipv4: true, ipv6: true, interfaces: [] }, kernelProtocol: { enabled: true, name: "kernel_sg", ipv4: true, ipv6: true, import: "none", export: "all", table: null, scanTime: null, persist: false } },
];

const formPolicy = (formAction = "all") => ({ mode: "combined", steps: [{ type: "form" }], filterId: null, formAction });
const channel = (family, exportAction = "none") => ({ enabled: true, importPolicy: formPolicy("all"), exportPolicy: formPolicy(exportAction), exportDefineId: family === "ipv4" ? "define-v4" : "define-v6", table: null, preference: null, importKeepFiltered: false, rpkiReload: "default", importLimit: { value: null, action: "warn" }, receiveLimit: { value: null, action: "warn" }, exportLimit: { value: null, action: "warn" }, mandatory: false, nextHopKeep: "default", nextHopSelf: "default", nextHopAddress: null, nextHopPrefer: "default", linkLocalNextHopFormat: "default", gateway: "direct", igpTable: null, importTable: false, exportTable: false, secondary: false, extendedNextHop: family === "ipv4", requireExtendedNextHop: false, addPaths: "off", requireAddPaths: false, aigp: "default", cost: null, gracefulRestart: "default", longLivedGracefulRestart: "default", longLivedStaleTime: null, minLongLivedStaleTime: null, maxLongLivedStaleTime: null, raw: "" });
const bgp = () => ({ connectionMode: "multihop", multihopTtl: 64, passive: false, bfd: "off", bfdOptions: "", ttlSecurity: false, description: "生产边缘互联", routerId: null, vrf: null, interface: null, onlink: false, authentication: "none", password: null, aoKeys: "", setkey: "default", strictBind: false, freeBind: false, checkLink: "default", rsClient: false, confederation: null, confederationMember: false, allowLocalPref: false, allowMed: false, allowLocalAs: null, allowAsSets: "default", enforceFirstAs: true, routeRefresh: "default", enhancedRouteRefresh: "default", requireRouteRefresh: false, requireEnhancedRouteRefresh: false, gracefulRestart: "aware", gracefulRestartTime: 120, minGracefulRestartTime: null, maxGracefulRestartTime: null, requireGracefulRestart: false, longLivedGracefulRestart: "default", longLivedStaleTime: null, minLongLivedStaleTime: null, maxLongLivedStaleTime: null, requireLongLivedGracefulRestart: false, interpretCommunities: "default", enableAs4: "default", requireAs4: false, extendedMessages: false, requireExtendedMessages: false, capabilities: "on", requireCapabilities: false, advertiseHostname: false, requireHostname: false, disableAfterError: false, disableAfterCease: "default", holdTime: 180, minHoldTime: null, startupHoldTime: null, keepaliveTime: 60, minKeepaliveTime: null, sendHoldTime: null, connectDelayTime: null, connectRetryTime: null, errorWaitMin: null, errorWaitMax: null, errorForgetTime: null, pathMetric: "default", medMetric: false, deterministicMed: false, igpMetric: "default", preferOlder: false, defaultMed: null, defaultLocalPref: 100, localRole: "", requireRoles: false, rrClient: false, rrClusterId: null, raw: "" });
const sessions = [
  { id: "session-hk-transit", nodeId: "demo-edge", peerId: "peer-transit", protocolName: "ebgp_transit_v4", localAddress: "203.0.113.10", localAsn: 64512, localPort: 179, bgp: bgp(), channels: { ipv4: channel("ipv4", "all"), ipv6: { ...channel("ipv6"), enabled: false } }, enabled: true, sessionType: "ebgp" },
  { id: "session-hk-v6", nodeId: "demo-edge", peerId: "peer-v6", protocolName: "ebgp_v6_cloud", localAddress: "2001:db8:10::10", localAsn: 64512, localPort: 179, bgp: bgp(), channels: { ipv4: { ...channel("ipv4", "none"), enabled: false }, ipv6: channel("ipv6", "all") }, enabled: true, sessionType: "ebgp" },
];
const peers = [
  { id: "peer-transit", nodeId: "demo-edge", name: "上游 Transit AS64513", address: "203.0.113.1", asn: 64513, port: 179 },
  { id: "peer-v6", nodeId: "demo-edge", name: "Cloud IPv6 Peer", address: "2001:db8:10::1", asn: 64514, port: 179 },
];
const inventory = {
  version: 28, nodes, peers,
  defines: [
    { id: "define-v4", label: "客户 IPv4 前缀", name: "customer_v4", enabled: true, nodeIds: null, type: "cidr4", entrySource: { kind: "manual" }, entries: ["198.51.100.0/24", "203.0.113.0/25"], sync: { status: "never", lastAttemptAt: null, lastSuccessAt: null, nextRefreshAt: null, error: null, contentHash: null } },
    { id: "define-v6", label: "客户 IPv6 前缀", name: "customer_v6", enabled: true, nodeIds: ["demo-edge", "demo-tokyo"], type: "cidr6", entrySource: { kind: "manual" }, entries: ["2001:db8:100::/48"], sync: { status: "never", lastAttemptAt: null, lastSuccessAt: null, nextRefreshAt: null, error: null, contentHash: null } },
    { id: "define-as-set", label: "AS-SET 上游前缀", name: "transit_as_set", enabled: true, nodeIds: null, type: "cidr4", entrySource: { kind: "irr-as-set", asSet: "AS64513:AS-EXAMPLE", server: "rr.ntt.net", databases: ["RIPE"], refreshIntervalSeconds: 3600, prefixLimit: 5000, allowMoreSpecific: true }, entries: ["192.0.2.0/24", "198.18.0.0/15"], sync: { status: "ready", lastAttemptAt: "2026-09-06T08:00:00Z", lastSuccessAt: "2026-09-06T08:00:05Z", nextRefreshAt: "2026-09-06T09:00:00Z", error: null, contentHash: "demo-hash" } },
  ],
  functions: [{ id: "fn-tag", label: "标记客户路由", name: "tag_customer", enabled: true, nodeIds: null, callable: true, source: "function tag_customer() { bgp_community.add((64512, 100)); }" }],
  filters: [{ id: "filter-import", label: "上游导入策略", name: "from_transit", enabled: true, nodeIds: null, source: "filter from_transit { tag_customer(); if net ~ customer_v4 then accept; reject; }" }],
  rpki: [{ id: "rpki-demo", label: "生产 RPKI-RTR", name: "rpki_prod", enabled: true, nodeIds: null, sourceType: "server", roa4Table: "ROA4_PROD", roa6Table: "ROA6_PROD", remote: "rpki.example.net", port: 323, localAddress: null, refresh: 900, keepRefresh: true, retry: 300, keepRetry: true, expire: 3600, keepExpire: true, ignoreMaxLength: "default", minVersion: null, maxVersion: null, transport: "tcp", authentication: "none", password: null, birdPrivateKey: null, remotePublicKey: null, user: null }],
  staticProtocols: [{ id: "static-demo", nodeId: "demo-edge", label: "边缘黑洞与客户路由", name: "static_customer_routes", family: "ipv4", defineId: "define-v4", action: null, routeActions: { "198.51.100.0/24": "blackhole", "203.0.113.0/25": "via 10.10.0.1" }, routeFilters: {}, import: "all", export: "none", raw: "", enabled: true }],
  directProtocols: [{ id: "direct-demo", label: "边缘直连接口", name: "direct_hk", nodeId: "demo-edge", interfaces: ["eth0", "wg0"], ipv4: true, ipv6: true, enabled: true }],
  kernelProtocols: [{ id: "kernel-demo", label: "全局 FIB 下发", name: "kernel_all", nodeIds: null, ipv4: true, ipv6: true, importPolicy: formPolicy("none"), exportPolicy: formPolicy("all"), table: null, scanTime: 20, persist: false, enabled: true }],
  sourcePolicies: [{ id: "source-demo", label: "业务源地址出口", enabled: true, nodeIds: ["demo-edge", "demo-tokyo"], groups: [{ id: "hk", egressAddress: "10.10.0.1", sources: ["198.51.100.10/32", "198.51.100.11/32"], kernelTable: 50000, ruleSlot: 0 }, { id: "tokyo", egressAddress: "10.10.0.20", sources: ["203.0.113.10/32"], kernelTable: 50001, ruleSlot: 1 }], rulePriorityBase: 10000, copyInternalRoutes: false, internalDefineIds: [] }],
  sessions, pipes: [], ibgpDomains: [], ospfDomains: [], ospfLayout: {},
};

const runtime = { nodeId: "demo-edge", reachable: true, bird2: true, version: "2.18", error: null, protocols: [
  { name: "ebgp_transit_v4", configured: true, disabled: false, state: "Established", established: true, neighbor: "203.0.113.1", neighborAs: 64513, imported: 42, exported: 8, channels: { ipv4: { state: "UP", table: "master4", imported: 42, exported: 8, preferred: 42 } } },
  { name: "ebgp_v6_cloud", configured: true, disabled: false, state: "Established", established: true, neighbor: "2001:db8:10::1", neighborAs: 64514, imported: 18, exported: 2, channels: { ipv6: { state: "UP", table: "master6", imported: 18, exported: 2, preferred: 18 } } },
  { name: "direct_hk", configured: true, disabled: false, state: "Running", established: false, neighbor: null, neighborAs: null, imported: 6, exported: 0 },
  { name: "kernel_all", configured: true, disabled: false, state: "Running", established: false, neighbor: null, neighborAs: null, imported: 0, exported: 51 },
] };

const dashboard = {
  inventory,
  selection: { nodeId: "demo-edge", peerId: "peer-transit" },
  node: nodes[0],
  peers: peers.map((peer) => ({ ...peer, session: sessions.find((session) => session.peerId === peer.id) ?? null, protocol: runtime.protocols.find((protocol) => protocol.name === sessions.find((session) => session.peerId === peer.id)?.protocolName) ?? null })),
  cidrDefines: { ipv4: inventory.defines.filter((item) => item.type === "cidr4"), ipv6: inventory.defines.filter((item) => item.type === "cidr6") },
  defines: inventory.defines, functions: inventory.functions, filters: inventory.filters, rpki: inventory.rpki, staticProtocols: inventory.staticProtocols, directProtocols: inventory.directProtocols, kernelProtocols: inventory.kernelProtocols, sourcePolicies: inventory.sourcePolicies,
  selectedPeer: null,
  runtime,
  health: { status: "ready", totalNodes: 3, onlineNodes: 3, activeSessions: 2, normalSessions: 2, abnormalSessions: 0, nodeStatuses: nodes.map((node) => ({ nodeId: node.id, name: node.name, status: "ready", reachable: true, bird2: true, version: "2.18", error: null, activeSessions: node.id === "demo-edge" ? 2 : 0, normalSessions: node.id === "demo-edge" ? 2 : 0 })) },
  established: true, config: "protocol bgp ebgp_transit_v4 {\n  local 203.0.113.10 as 64512;\n  neighbor 203.0.113.1 as 64513;\n  ipv4 { import all; export filter from_transit; }\n}", events: [{ timestamp: "2026-09-06T08:10:00Z", level: "info", message: "已应用 eBGP 会话 ebgp_transit_v4", nodeId: "demo-edge" }],
};
dashboard.selectedPeer = dashboard.peers[0];

const ibgpDomain = {
  id: "ibgp-demo", name: "核心 iBGP 域", asn: 64512,
  members: nodes.map((node, index) => ({ nodeId: node.id, address: node.igpAddress })),
  adjacencies: [{ id: "adj-demo-1", leftNodeId: "demo-edge", rightNodeId: "demo-tokyo", enabled: true, leftSessionId: "ibgp-demo-left", rightSessionId: "ibgp-demo-right" }],
  layout: { "demo-edge": { x: 100, y: 210, locked: false }, "demo-tokyo": { x: 460, y: 120, locked: false }, "demo-singapore": { x: 460, y: 360, locked: false } },
};
const ibgpSessions = [
  { id: "ibgp-demo-left", nodeId: "demo-edge", peerId: "ibgp-peer-left", protocolName: "ibgp_core_edge", localAddress: "10.10.0.10", localAsn: 64512, localPort: 179, bgp: { ...bgp(), rrClient: true, rrClusterId: "10.255.0.1" }, channels: { ipv4: channel("ipv4", "all"), ipv6: channel("ipv6", "all") }, enabled: true, sessionType: "ibgp", managedBy: { kind: "ibgp-domain", domainId: "ibgp-demo", adjacencyId: "adj-demo-1" } },
  { id: "ibgp-demo-right", nodeId: "demo-tokyo", peerId: "ibgp-peer-right", protocolName: "ibgp_core_tokyo", localAddress: "10.10.0.20", localAsn: 64512, localPort: 179, bgp: { ...bgp(), rrClient: false, rrClusterId: "10.255.0.1" }, channels: { ipv4: channel("ipv4", "all"), ipv6: channel("ipv6", "all") }, enabled: true, sessionType: "ibgp", managedBy: { kind: "ibgp-domain", domainId: "ibgp-demo", adjacencyId: "adj-demo-1" } },
];

const ospfNodeConfig = (nodeId, routerId, versions = ["ospfv2", "ospfv3"]) => ({
  nodeId, enabled: true, versions, routerId,
  importPolicies: { ospfv2: formPolicy("all"), ospfv3: formPolicy("all") },
  exportPolicies: { ospfv2: formPolicy("none"), ospfv3: formPolicy("none") },
  exportDefineIds: { ospfv2: null, ospfv3: null }, bfd: true, gracefulRestart: true, redistributeStatic: true,
  protocolOptions: { rfc1583compat: false, rfc5838: true, instanceId: null, stubRouter: false, tick: null, ecmp: true, ecmpLimit: 32, mergeExternal: false, gracefulRestartMode: "aware", gracefulRestartTime: 120 },
  areaOptions: { "0.0.0.0": { stub: false, nssa: false, summary: null, defaultNssa: false, defaultCost: null, defaultCost2: null, translator: false, translatorStability: null, networks: [], external: [], stubnets: [] } }, virtualLinks: [],
});
const ospfOptions = { instanceId: null, stub: false, poll: null, retransmit: null, transmitDelay: null, priority: 1, wait: null, deadMode: "count", rxBuffer: null, txLength: null, type: "ptp", linkLsaSuppression: false, strictNonbroadcast: false, realBroadcast: false, ptpNetmask: false, ptpAddress: false, secondary: false, checkLink: true, bfd: true, ecmpWeight: null, ttlSecurity: "off", txClass: null, txDscp: null, txPriority: null, password: null, passwordOptions: {}, neighbors: [] };
const ospfDomain = {
  id: "ospf-demo", name: "生产骨干 OSPF 域", nodeConfigs: [ospfNodeConfig("demo-edge", "198.51.100.10"), ospfNodeConfig("demo-tokyo", "198.51.100.20"), ospfNodeConfig("demo-singapore", "198.51.100.30")],
  links: [
    { id: "ospf-link-hk-tokyo", fromNodeId: "demo-edge", toNodeId: "demo-tokyo", area: "0.0.0.0", localInterface: "wg-hk-tokyo", remoteInterface: "wg-tokyo-hk", cost: 10, hello: 10, dead: 40, passive: false, authentication: "none", options: { ...ospfOptions, type: "ptp" } },
    { id: "ospf-link-tokyo-sg", fromNodeId: "demo-tokyo", toNodeId: "demo-singapore", area: "0.0.0.0", localInterface: "wg-tokyo-sg", remoteInterface: "wg-sg-tokyo", cost: 20, hello: 10, dead: 40, passive: false, authentication: "none", options: { ...ospfOptions, type: "ptp" } },
    { id: "ospf-link-sg-hk", fromNodeId: "demo-singapore", toNodeId: "demo-edge", area: "0.0.0.0", localInterface: "wg-sg-hk", remoteInterface: "wg-hk-sg", cost: 30, hello: 10, dead: 40, passive: false, authentication: "none", options: { ...ospfOptions, type: "ptp" } },
  ], layout: { "demo-edge": { x: 430, y: 270, locked: false }, "demo-tokyo": { x: 820, y: 150, locked: false }, "demo-singapore": { x: 820, y: 390, locked: false } },
};

function makeIbgpResponse() {
  return { domains: [ibgpDomain], inventory: { ...inventory, ibgpDomains: [ibgpDomain], sessions: [...sessions, ...ibgpSessions], peers: [...peers, { id: "ibgp-peer-left", nodeId: "demo-edge", name: "iBGP 对端 Tokyo", address: "10.10.0.20", asn: 64512, port: 179, managedBy: { kind: "ibgp-domain", domainId: "ibgp-demo", adjacencyId: "adj-demo-1" } }, { id: "ibgp-peer-right", nodeId: "demo-tokyo", name: "iBGP 对端 Hong Kong", address: "10.10.0.10", asn: 64512, port: 179, managedBy: { kind: "ibgp-domain", domainId: "ibgp-demo", adjacencyId: "adj-demo-1" } }] } };
}

const ospfRuntime = {
  domainId: ospfDomain.id,
  nodes: nodes.map(node => {
    const neighbors = nodes.filter(peer => peer.id !== node.id).map(peer => {
      const link = ospfDomain.links.find(item =>
        [item.fromNodeId, item.toNodeId].every(id => id === node.id || id === peer.id));
      return {
        version: "ospfv2", routerId: peer.routerId, priority: 1, state: "Full", deadTime: 32,
        interface: node.id === link.fromNodeId ? link.localInterface : link.remoteInterface, address: peer.igpAddress,
      };
    });
    const protocol = { state: "up", areasAvailable: true, areas: [{ area: "0.0.0.0", interfaces: 2, neighbors: 2, adjacentNeighbors: 2 }] };
    return {
      nodeId: node.id, name: node.name, runtime: {
        v2: { state: "Full", neighbors: 2, routes: 2, protocol },
        v3: { state: "Full", neighbors: 2, routes: 0, protocol },
        neighbors, routesTruncated: false,
        routes: neighbors.map(peer => ({ version: "ospfv2", prefix: peer.routerId + "/32", summary: "via " + peer.address })),
      },
    };
  }),
};

// Only the browser sees the demo session. No login, deployment or runtime
// request should ever reach an instance serving the frontend.
const responses = new Map([
  ["/api/auth/status", { configured: true, authenticated: true }],
  ["/api/health", { recovery: "idle" }],
  ["/api/dashboard", dashboard],
  ["/api/sessions/editor-context", { inventoryRevision: inventory.version, session: sessions[0] }],
  ["/api/sessions/preview", {
    valid: true, inventoryRevision: inventory.version, previewId: "demo", candidateHash: "demo",
    session: sessions[0], config: dashboard.config, sessionConfig: dashboard.config,
    previousConfig: dashboard.config, diff: "", events: dashboard.events, validation: { ok: true },
  }],
  ["/api/ibgp-domains", makeIbgpResponse()],
  ["/api/ospf", {
    domains: [ospfDomain], drafts: {}, layout: ospfDomain.layout,
    inventory: { ...inventory, ospfDomains: [ospfDomain], ospfLayout: ospfDomain.layout },
  }],
  ["/api/ospf/render", { configs: nodes.map(node => ({
    nodeId: node.id, config: "protocol ospf v2 backbone {\n  router id " + node.routerId + ";\n}",
  })) }],
  ["/api/ospf/ospf-demo/runtime", ospfRuntime],
]);
for (const node of nodes) {
  const protocols = ibgpSessions.filter(session => session.nodeId === node.id).map(session => ({
    name: session.protocolName, configured: true, state: "Established", established: true,
  }));
  responses.set("/api/nodes/" + node.id + "/runtime", { nodeId: node.id, runtime: { ...runtime, nodeId: node.id, protocols } });
  const interfaces = ospfDomain.links.flatMap(link => link.fromNodeId === node.id ? [link.localInterface] :
    link.toNodeId === node.id ? [link.remoteInterface] : []);
  responses.set("/api/nodes/" + node.id + "/interfaces", { interfaces });
}

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, colorScheme: "light",
    serviceWorkers: "block", reducedMotion: "reduce", timezoneId: "Asia/Shanghai",
  });
  page.setDefaultTimeout(4500);
  await page.clock.setFixedTime(new Date("2026-09-06T08:12:30Z"));
  const errors = [];
  const recordError = message => { errors.push(message); console.error(message); };
  page.on("pageerror", error => recordError(error.message));
  if (!process.env.BIRDBOX_SCREENSHOT_URL) {
    const files = new Set(["index.html", "styles.css", "birdbox.svg", "migrated/console.css", "migrated/app-root.js", "migrated/theme-init.js"]);
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname.slice(1) || "index.html";
      if (!files.has(path) && !/^migrated\/chunks\/[\w-]+-[\w-]{8,}\.js$/.test(path)) {
        recordError("缺少静态资源 " + path);
        return route.abort();
      }
      return route.fulfill({ path: fileURLToPath(new URL("../public/" + path, import.meta.url)) });
    });
  }
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (!responses.has(path)) {
      recordError("未模拟请求 " + path);
      return route.abort();
    }
    return route.fulfill({ json: responses.get(path) });
  });

  const images = new Map();
  async function capture(filename, target = page) {
    images.set(filename, await target.screenshot({ animations: "disabled" }));
  }
  await page.goto(baseURL);
  await page.locator("#sessionEditorApp").getByText("当前草稿已通过预检").waitFor();
  await page.locator(".channel-summary").waitFor();
  await capture("ebgp-overview.png");
  await page.locator("#resourceWorkspaceTab").click();
  await page.locator("#resource-nodes tbody tr").first().waitFor();
  await capture("resource-management.png");
  await page.locator("#resourceDirectsTab").click();
  await page.locator("#resource-directs tbody tr").first().waitFor();
  await capture("resource-direct-kernel.png");
  await page.locator("#ibgpWorkspaceTab").click();
  await page.locator(".ibgp-pair-workspace .status-established").first().waitFor();
  await capture("ibgp-domain.png");
  await page.locator("#ospfWorkspaceTab").click();
  await page.getByRole("button", { name: "我已了解风险，继续" }).click();
  await page.locator(".ospf-topology-node").filter({ hasText: "香港边缘节点" }).click();
  await page.locator(".ospf-inspector-runtime-summary strong").first().filter({ hasText: /^2$/ }).waitFor();
  await capture("ospf-domain.png");
  await page.locator(".ospf-inspector-runtime-summary .runtime-summary-card").first().click();
  await page.locator("#ospfRuntimeDialogTitle").waitFor();
  await capture("ospf-runtime-details.png", page.locator(".ospf-runtime-dialog"));

  if (errors.length) throw new Error(errors.join("\n"));
  for (const [name, image] of images) await fs.writeFile(new URL(name, outputDir), image);
  console.log("已生成", images.size, "张文档截图", fileURLToPath(outputDir));
} finally {
  await browser.close();
}
