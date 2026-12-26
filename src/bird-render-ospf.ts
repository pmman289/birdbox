import net from "node:net";
import type { ManagedNode, OspfDomain, OspfPasswordOptions } from "../packages/contracts/src/inventory.js";
import type { PolicyBindings } from "./bird-bindings.js";
import { assertValidation } from "./bird-normalize-common.js";
import { birdString, renderPolicy } from "./bird-render-policy.js";
import { ospfLinkOptions, ospfProtocolName } from "./ospf.js";

const ospfAuthAlgorithms = new Map([
  ["keyed-md5", "keyed md5"], ["keyed-sha1", "keyed sha1"], ["hmac-sha1", "hmac sha1"],
  ["hmac-sha256", "hmac sha256"], ["hmac-sha384", "hmac sha384"], ["hmac-sha512", "hmac sha512"],
]);
const renderPassword = (indent: string, password: string, options: OspfPasswordOptions | undefined): string => {
  assertValidation(!/[\u0000-\u001f\u007f]/.test(password), "OSPF 密码不能包含控制字符");
  if (!options || Object.keys(options).length === 0) return `${indent}password ${birdString(password)};\n`;
  let text = `${indent}password ${birdString(password)} {\n`;
  if (options.id != null) {
    const id = Number(options.id);
    assertValidation(Number.isInteger(id) && id >= 0 && id <= 255, "OSPF 密码 ID 必须是 0-255 的整数");
    text += `${indent}  id ${id};\n`;
  }
  for (const [key, directive] of [["generateFrom", "generate from"], ["generateTo", "generate to"], ["acceptFrom", "accept from"], ["acceptTo", "accept to"], ["from", "from"], ["to", "to"]] as const) {
    if (options[key]) {
      const value = String(options[key]);
      assertValidation(!/[\u0000-\u001f\u007f]/.test(value), `OSPF 密码 ${directive} 时间不能包含控制字符`);
      text += `${indent}  ${directive} ${birdString(value)};\n`;
    }
  }
  if (options.algorithm) {
    const algorithm = ospfAuthAlgorithms.get(String(options.algorithm));
    assertValidation(Boolean(algorithm), `不支持的 OSPF 认证算法：${String(options.algorithm)}`);
    text += `${indent}  algorithm ${algorithm};\n`;
  }
  return `${text}${indent}};\n`;
};

export function renderOspfForNode(node: ManagedNode, domains: OspfDomain[], bindings: PolicyBindings) {
  let needsBfd = false;
  let output = "";
  for (const domain of domains) {
    const config = domain.nodeConfigs.find((item) => item.nodeId === node.id);
    if (!config || !config.enabled) continue;
    const areas = new Map<string, OspfDomain["links"]>();
    const nodeLinks = domain.links.filter(link => link.fromNodeId === node.id || link.toNodeId === node.id);
    for (const link of nodeLinks) {
      assertValidation(link.authentication !== "ipsec", `OSPF 链路 ${link.id} 的 IPsec 认证不受 BIRD 配置支持，请改用 Simple 或 Cryptographic`);
      const iface = link.fromNodeId === node.id ? link.localInterface : link.remoteInterface;
      const existing = areas.get(link.area) ?? [];
      existing.push({ ...link, localInterface: iface, options: ospfLinkOptions(link, node.id) });
      areas.set(link.area, existing);
    }
    for (const area of Object.keys(config.areaOptions ?? {})) if (!areas.has(area)) areas.set(area, []);
    for (const virtualLink of config.virtualLinks ?? []) if (!areas.has(virtualLink.area)) areas.set(virtualLink.area, []);
    // BIRD refuses a protocol block without any configured areas.
    if (areas.size === 0) continue;
    for (const version of config.versions) {
      const family = version === "ospfv2" ? "ipv4" : "ipv6";
      output += `\nprotocol ospf ${version === "ospfv3" ? "v3" : "v2"} ${ospfProtocolName(domain, version)} {\n`;
      // Authentication is scoped to the endpoint rendered for this node. A
      // domain may legitimately contain a v2-only Simple-authenticated link
      // alongside an unrelated v3 node/link; do not reject that unrelated
      // link while rendering the v3 node.
      for (const link of nodeLinks) {
        if (version === "ospfv3" && link.authentication === "simple") {
          assertValidation(false, `OSPFv3 链路 ${link.id} 不支持 Simple 认证，请使用 Cryptographic`);
        }
      }
      if (config.routerId) output += `  router id ${config.routerId};\n`;
      const protocolOptions = config.protocolOptions ?? {};
      if (protocolOptions.rfc1583compat === true) output += "  rfc1583compat yes;\n";
      if (version === "ospfv3" && protocolOptions.rfc5838 === false) output += "  rfc5838 no;\n";
      if (protocolOptions.instanceId != null) output += `  instance id ${protocolOptions.instanceId};\n`;
      if (protocolOptions.stubRouter === true) output += "  stub router yes;\n";
      if (protocolOptions.tick != null) output += `  tick ${protocolOptions.tick};\n`;
      if (protocolOptions.ecmp != null) output += `  ecmp ${protocolOptions.ecmp ? "yes" : "no"}${protocolOptions.ecmpLimit != null ? ` limit ${protocolOptions.ecmpLimit}` : ""};\n`;
      if (protocolOptions.mergeExternal === true) output += "  merge external yes;\n";
      const restartMode = protocolOptions.gracefulRestartMode ?? (config.gracefulRestart ? "on" : "aware");
      if (restartMode) output += `  graceful restart ${restartMode};\n`;
      if (protocolOptions.gracefulRestartTime != null) output += `  graceful restart time ${protocolOptions.gracefulRestartTime};\n`;
      const importPolicy = config.importPolicies[version];
      const exportPolicy = config.exportPolicies[version];
      const defineId = config.exportDefineIds[version];
      const candidate = defineId ? bindings.defineMap.get(defineId) : null;
      const define = candidate?.type === (family === "ipv4" ? "cidr4" : "cidr6") ? candidate : null;
      output += `  ${family} {\n`;
      output += renderPolicy(importPolicy, "import", define, bindings);
      const renderedExport = renderPolicy(exportPolicy, "export", define, bindings);
      if (!config.redistributeStatic) {
        output += renderedExport;
      } else {
        // Static redistribution is an additive export rule. A named custom
        // filter cannot be composed safely, so fail validation instead of
        // silently ignoring the checkbox.
        assertValidation(exportPolicy.mode !== "custom", "启用静态路由重分发时不能使用自定义 Export Filter");
        if (renderedExport.startsWith("    export filter {")) {
          output += renderedExport.replace("    export filter {\n", "    export filter {\n      if source = RTS_STATIC then accept;\n");
        } else {
          const decision = exportPolicy.formAction === "all" ? "      accept;\n" : "      reject;\n";
          output += `    export filter {\n      if source = RTS_STATIC then accept;\n${decision}    };\n`;
        }
      }
      output += "  };\n";
      for (const [area, links] of areas) {
        output += `  area ${area} {\n`;
        const areaOptions = config.areaOptions?.[area] ?? {};
        const areaFamily = version === "ospfv2" ? 4 : 6;
        const prefixMatchesVersion = (prefix: string): boolean => net.isIP(prefix.split("/", 1)[0] ?? "") === areaFamily;
        if (areaOptions.stub) output += "    stub;\n";
        if (areaOptions.nssa) output += "    nssa;\n";
        if (areaOptions.summary != null) output += `    summary ${areaOptions.summary ? "yes" : "no"};\n`;
        if (areaOptions.defaultNssa) output += "    default nssa yes;\n";
        if (areaOptions.defaultCost != null) output += `    default cost ${areaOptions.defaultCost};\n`;
        if (areaOptions.defaultCost2 != null) output += `    default cost2 ${areaOptions.defaultCost2};\n`;
        if (areaOptions.translator) output += "    translator yes;\n";
        if (areaOptions.translatorStability != null) output += `    translator stability ${areaOptions.translatorStability};\n`;
        const networks = (areaOptions.networks ?? []).filter((item) => prefixMatchesVersion(item.prefix));
        if (networks.length) {
          output += "    networks {\n";
          for (const network of networks) output += `      ${network.prefix}${network.hidden ? " hidden" : ""};\n`;
          output += "    };\n";
        }
        const external = (areaOptions.external ?? []).filter((item) => prefixMatchesVersion(item.prefix));
        if (external.length) {
          output += "    external {\n";
          for (const item of external) output += `      ${item.prefix}${item.hidden ? " hidden" : ""}${item.tag != null ? ` tag ${item.tag}` : ""};\n`;
          output += "    };\n";
        }
        for (const stubnet of (areaOptions.stubnets ?? []).filter((item) => prefixMatchesVersion(item.prefix))) {
          const hasOptions = stubnet.hidden || stubnet.summary || stubnet.cost != null;
          output += `    stubnet ${stubnet.prefix}${hasOptions ? " {" : ";"}\n`;
          if (hasOptions) {
            if (stubnet.hidden) output += "      hidden yes;\n";
            if (stubnet.summary) output += "      summary yes;\n";
            if (stubnet.cost != null) output += `      cost ${stubnet.cost};\n`;
            output += "    };\n";
          }
        }
        // Multiple NBMA/PtMP adjacencies may share one physical interface.
        // Emit one interface block and list each peer as a BIRD neighbor.
        const interfaceGroups = new Map<string, { link: OspfDomain["links"][number]; neighbors: Map<string, boolean> }>();
        const neighborFamily = version === "ospfv2" ? 4 : 6;
        for (const link of links) {
          const key = link.localInterface;
          let group = interfaceGroups.get(key);
          const linkOptions = link.options ?? {};
          if (!group) {
            group = { link, neighbors: new Map() };
            interfaceGroups.set(key, group);
          }
          for (const neighbor of linkOptions.neighbors ?? []) {
            // OSPFv2 and OSPFv3 use different neighbor address families. A
            // shared inventory list may contain both; never emit an address
            // into the protocol block where it cannot form an adjacency.
            if (net.isIP(neighbor.address) !== neighborFamily) continue;
            group.neighbors.set(neighbor.address, group.neighbors.get(neighbor.address) === true || neighbor.eligible === true);
          }
        }
        for (const group of interfaceGroups.values()) {
          const link = group.link;
          const options = link.options ?? {};
          output += `    interface ${birdString(link.localInterface)}${options.instanceId != null ? ` instance ${options.instanceId}` : ""} {\n`;
          output += `      cost ${link.cost};\n      hello ${link.hello};\n`;
          if (options.poll != null) output += `      poll ${options.poll};\n`;
          if (options.retransmit != null) output += `      retransmit ${options.retransmit};\n`;
          if (options.transmitDelay != null) output += `      transmit delay ${options.transmitDelay};\n`;
          if (options.priority != null) output += `      priority ${options.priority};\n`;
          if (options.wait != null) output += `      wait ${options.wait};\n`;
          if (options.deadMode === "seconds") output += `      dead ${link.dead};\n`;
          else output += `      dead count ${Math.max(1, Math.floor(link.dead / link.hello))};\n`;
          if (link.passive || options.stub) output += "      stub yes;\n";
          if (options.rxBuffer != null) output += `      rx buffer ${options.rxBuffer};\n`;
          if (options.txLength != null) output += `      tx length ${options.txLength};\n`;
          // OSPF links default to point-to-point; emit it explicitly so the
          // generated config does not depend on BIRD's interface heuristics.
          output += `      type ${options.type ?? "ptp"};\n`;
          // Link-LSA is an OSPFv3-only interface option. BIRD rejects it in
          // an OSPFv2 protocol, so keep the version gate in the renderer.
          if (version === "ospfv3" && options.linkLsaSuppression) output += "      link lsa suppression yes;\n";
          if (options.strictNonbroadcast) output += "      strict nonbroadcast yes;\n";
          // BIRD accepts these three switches only in an OSPFv2 interface.
          // Keep legacy values in inventory, but never emit them into v3.
          if (version === "ospfv2") {
            if (options.realBroadcast) output += "      real broadcast yes;\n";
            if (options.ptpNetmask) output += "      ptp netmask yes;\n";
            if (options.ptpAddress) output += "      ptp address yes;\n";
          }
          // `secondary` is not an OSPF interface directive in supported BIRD
          // 2.x releases. It remains a tolerated legacy field for migration,
          // but is intentionally omitted from generated configuration.
          if (options.checkLink === false) output += "      check link no;\n";
          if (options.bfd ?? config.bfd) {
            needsBfd = true;
            output += "      bfd yes;\n";
          }
          if (options.ecmpWeight != null) output += `      ecmp weight ${options.ecmpWeight};\n`;
          if (options.ttlSecurity === "on") output += "      ttl security yes;\n";
          else if (options.ttlSecurity === "tx-only") output += "      ttl security tx only;\n";
          if (options.txClass != null) output += `      tx class ${options.txClass};\n`;
          if (options.txDscp != null) {
            assertValidation(Number.isInteger(options.txDscp) && options.txDscp >= 0 && options.txDscp <= 63, "OSPF TX DSCP 必须是 0-63 的整数");
            output += `      tx dscp ${options.txDscp};\n`;
          }
          if (options.txPriority != null) output += `      tx priority ${options.txPriority};\n`;
          if (link.authentication !== "none") {
            const auth = link.authentication === "simple" ? "simple" : "cryptographic";
            output += `      authentication ${auth};\n`;
          }
          if (link.authentication !== "none" && options.password) output += renderPassword("      ", options.password, options.passwordOptions);
          const neighbors = [...group.neighbors].map(([address, eligible]) => ({ address, eligible }));
          if (neighbors.length) {
            output += "      neighbors {\n";
            for (const neighbor of neighbors) output += `        ${neighbor.address}${neighbor.eligible ? " eligible" : ""};\n`;
            output += "      };\n";
          }
          output += "    };\n";
        }
        for (const virtualLink of (config.virtualLinks ?? []).filter((item) => item.area === area)) {
          output += `    virtual link ${virtualLink.id}${virtualLink.instanceId != null ? ` instance ${virtualLink.instanceId}` : ""} {\n`;
          if (virtualLink.hello != null) output += `      hello ${virtualLink.hello};\n`;
          if (virtualLink.retransmit != null) output += `      retransmit ${virtualLink.retransmit};\n`;
          if (virtualLink.wait != null) output += `      wait ${virtualLink.wait};\n`;
          if (virtualLink.dead != null) output += `      dead ${virtualLink.dead};\n`;
          if (virtualLink.authentication && virtualLink.authentication !== "none") output += `      authentication ${virtualLink.authentication};\n`;
          if (virtualLink.authentication !== "none" && virtualLink.password) output += renderPassword("      ", virtualLink.password, virtualLink.passwordOptions);
          output += "    };\n";
        }
        output += "  };\n";
      }
      output += "}\n";
    }
  }
  return { config: output, needsBfd };
}
