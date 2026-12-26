import type { BgpChannel, BgpSession, ChannelLimit, ManagedNode, Peer } from "../packages/contracts/src/inventory.js";
import { resolveSession, type PolicyBindings } from "./bird-bindings.js";
import { channelRequiresExtendedNextHop } from "./bird-normalize-common.js";
import { birdString, indentBirdBlock, renderPolicy } from "./bird-render-policy.js";
import { FAMILIES } from "./bird-routing-tables.js";

function renderSetting(name: string, value: string, spaces = 2): string {
  return value === "default" ? "" : `${" ".repeat(spaces)}${name} ${value};\n`;
}

function renderLimit(name: string, limit: ChannelLimit): string {
  return limit.value === null ? "" : `    ${name} ${limit.value} action ${limit.action};\n`;
}

function renderBgpOptions(session: BgpSession): string {
  const options = session.bgp;
  let output = options.connectionMode === "multihop"
    ? `  multihop ${options.multihopTtl};\n`
    : "  direct;\n";
  if (options.description) output += `  description ${birdString(options.description)};\n`;
  if (options.routerId) output += `  router id ${options.routerId};\n`;
  if (options.vrf) output += options.vrf === "default" ? "  vrf default;\n" : `  vrf ${birdString(options.vrf)};\n`;
  if (options.interface) output += `  interface ${birdString(options.interface)};\n`;
  if (options.onlink) output += "  onlink on;\n";
  if (options.authentication !== "none") output += `  authentication ${options.authentication};\n`;
  if (options.authentication === "md5") output += `  password ${birdString(options.password)};\n`;
  if (options.authentication === "ao") output += `  keys {\n${indentBirdBlock(options.aoKeys, 4)}  };\n`;
  output += renderSetting("setkey", options.setkey);
  if (options.passive) output += "  passive on;\n";
  if (options.bfd === "custom") output += `  bfd {\n${indentBirdBlock(options.bfdOptions, 4)}  };\n`;
  else if (options.bfd !== "off") output += `  bfd ${options.bfd};\n`;
  if (options.ttlSecurity) output += "  ttl security on;\n";
  if (options.strictBind) output += "  strict bind on;\n";
  if (options.freeBind) output += "  free bind on;\n";
  output += renderSetting("check link", options.checkLink);
  if (options.rsClient) output += "  rs client;\n";
  if (options.rrClient) output += "  rr client;\n";
  if (options.rrClusterId) output += `  rr cluster id ${options.rrClusterId};\n`;
  if (options.confederation !== null) output += `  confederation ${options.confederation};\n`;
  if (options.confederationMember) output += "  confederation member on;\n";
  if (options.allowLocalPref) output += "  allow bgp_local_pref on;\n";
  if (options.allowMed) output += "  allow bgp_med on;\n";
  if (options.allowLocalAs === "all") output += "  allow local as;\n";
  else if (options.allowLocalAs !== null) output += `  allow local as ${options.allowLocalAs};\n`;
  output += renderSetting("allow as sets", options.allowAsSets);
  if (options.enforceFirstAs) output += "  enforce first as on;\n";
  output += renderSetting("enable route refresh", options.routeRefresh);
  if (options.requireRouteRefresh) output += "  require route refresh on;\n";
  output += renderSetting("enable enhanced route refresh", options.enhancedRouteRefresh);
  if (options.requireEnhancedRouteRefresh) output += "  require enhanced route refresh on;\n";
  output += renderSetting("graceful restart", options.gracefulRestart);
  if (options.gracefulRestartTime !== null) output += `  graceful restart time ${options.gracefulRestartTime};\n`;
  if (options.minGracefulRestartTime !== null) output += `  min graceful restart time ${options.minGracefulRestartTime};\n`;
  if (options.maxGracefulRestartTime !== null) output += `  max graceful restart time ${options.maxGracefulRestartTime};\n`;
  if (options.requireGracefulRestart) output += "  require graceful restart on;\n";
  output += renderSetting("long lived graceful restart", options.longLivedGracefulRestart);
  if (options.longLivedStaleTime !== null) output += `  long lived stale time ${options.longLivedStaleTime};\n`;
  if (options.minLongLivedStaleTime !== null) output += `  min long lived stale time ${options.minLongLivedStaleTime};\n`;
  if (options.maxLongLivedStaleTime !== null) output += `  max long lived stale time ${options.maxLongLivedStaleTime};\n`;
  if (options.requireLongLivedGracefulRestart) output += "  require long lived graceful restart on;\n";
  output += renderSetting("interpret communities", options.interpretCommunities);
  output += renderSetting("enable as4", options.enableAs4);
  if (options.requireAs4) output += "  require as4 on;\n";
  if (options.extendedMessages) output += "  enable extended messages on;\n";
  if (options.requireExtendedMessages) output += "  require extended messages on;\n";
  output += renderSetting("capabilities", options.capabilities);
  if (options.advertiseHostname) output += "  advertise hostname on;\n";
  if (options.requireHostname) output += "  require hostname on;\n";
  if (options.disableAfterError) output += "  disable after error on;\n";
  output += renderSetting("disable after cease", options.disableAfterCease);
  if (options.holdTime !== null) output += `  hold time ${options.holdTime};\n`;
  if (options.minHoldTime !== null) output += `  min hold time ${options.minHoldTime};\n`;
  if (options.startupHoldTime !== null) output += `  startup hold time ${options.startupHoldTime};\n`;
  if (options.keepaliveTime !== null) output += `  keepalive time ${options.keepaliveTime};\n`;
  if (options.minKeepaliveTime !== null) output += `  min keepalive time ${options.minKeepaliveTime};\n`;
  if (options.sendHoldTime !== null) output += `  send hold time ${options.sendHoldTime};\n`;
  if (options.connectDelayTime !== null) output += `  connect delay time ${options.connectDelayTime};\n`;
  if (options.connectRetryTime !== null) output += `  connect retry time ${options.connectRetryTime};\n`;
  if (options.errorWaitMin !== null) output += `  error wait time ${options.errorWaitMin}, ${options.errorWaitMax};\n`;
  if (options.errorForgetTime !== null) output += `  error forget time ${options.errorForgetTime};\n`;
  output += renderSetting("path metric", options.pathMetric);
  if (options.medMetric) output += "  med metric on;\n";
  if (options.deterministicMed) output += "  deterministic med on;\n";
  output += renderSetting("igp metric", options.igpMetric);
  if (options.preferOlder) output += "  prefer older on;\n";
  if (options.defaultMed !== null) output += `  default bgp_med ${options.defaultMed};\n`;
  if (options.defaultLocalPref !== null) output += `  default bgp_local_pref ${options.defaultLocalPref};\n`;
  if (options.localRole) output += `  local role ${options.localRole};\n`;
  if (options.requireRoles) output += "  require roles on;\n";
  output += indentBirdBlock(options.raw, 2);
  return output;
}

function renderChannelOptions(options: BgpChannel): string {
  let output = "";
  if (options.table) output += `    table ${options.table};\n`;
  if (options.preference !== null) output += `    preference ${options.preference};\n`;
  if (options.importKeepFiltered) output += "    import keep filtered on;\n";
  output += renderSetting("rpki reload", options.rpkiReload, 4);
  output += renderLimit("import limit", options.importLimit);
  output += renderLimit("receive limit", options.receiveLimit);
  output += renderLimit("export limit", options.exportLimit);
  if (options.mandatory) output += "    mandatory on;\n";
  output += renderSetting("next hop keep", options.nextHopKeep, 4);
  output += renderSetting("next hop self", options.nextHopSelf, 4);
  if (options.nextHopAddress) output += `    next hop address ${options.nextHopAddress};\n`;
  if (options.nextHopPrefer !== "default") output += `    next hop prefer ${options.nextHopPrefer};\n`;
  if (options.linkLocalNextHopFormat !== "default") output += `    link local next hop format ${options.linkLocalNextHopFormat};\n`;
  if (options.gateway !== "default") output += `    gateway ${options.gateway};\n`;
  if (options.igpTable) output += `    igp table ${options.igpTable};\n`;
  if (options.importTable) output += "    import table on;\n";
  if (options.exportTable) output += "    export table on;\n";
  if (options.secondary) output += "    secondary on;\n";
  if (options.extendedNextHop) output += "    extended next hop on;\n";
  if (options.requireExtendedNextHop) output += "    require extended next hop on;\n";
  if (options.addPaths !== "off") output += `    add paths ${options.addPaths};\n`;
  if (options.requireAddPaths) output += "    require add paths on;\n";
  if (options.aigp !== "default") output += `    aigp ${options.aigp};\n`;
  if (options.cost !== null) output += `    cost ${options.cost};\n`;
  output += renderSetting("graceful restart", options.gracefulRestart, 4);
  output += renderSetting("long lived graceful restart", options.longLivedGracefulRestart, 4);
  if (options.longLivedStaleTime !== null) output += `    long lived stale time ${options.longLivedStaleTime};\n`;
  if (options.minLongLivedStaleTime !== null) output += `    min long lived stale time ${options.minLongLivedStaleTime};\n`;
  if (options.maxLongLivedStaleTime !== null) output += `    max long lived stale time ${options.maxLongLivedStaleTime};\n`;
  output += indentBirdBlock(options.raw, 4);
  return output;
}

export function renderBgpForNode(
  node: ManagedNode, peers: Peer[], sessions: BgpSession[], bindings: PolicyBindings,
) {
  const peerMap = new Map(peers.map((peer) => [peer.id, peer]));
  let config = "";
  let needsBfd = false;
  for (const session of sessions) {
    const { peer, exportDefines } = resolveSession(node, session, peerMap, bindings);
    if (session.bgp.bfd !== "off") needsBfd = true;
    config += `\nprotocol bgp ${session.protocolName} {\n` +
      `  local${session.localAddress ? ` ${session.localAddress}` : ""} port ${session.localPort} as ${session.localAsn};\n` +
      `  neighbor ${peer.address} port ${peer.port} as ${peer.asn};\n` +
      renderBgpOptions(session);
    for (const family of FAMILIES) {
      const channel = session.channels[family];
      if (!channel.enabled) continue;
      const effectiveChannel = channelRequiresExtendedNextHop(peer.address, family)
        ? { ...channel, extendedNextHop: true }
        : channel;
      config += `  ${family} {\n` +
        renderChannelOptions(effectiveChannel) +
        renderPolicy(channel.importPolicy, "import", exportDefines[family], bindings) +
        renderPolicy(channel.exportPolicy, "export", exportDefines[family], bindings) +
        "  };\n";
    }
    config += "}\n";
  }
  return { config, needsBfd };
}
