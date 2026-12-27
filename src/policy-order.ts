import type { BgpSession, ChannelPolicy, KernelProtocol, OspfDomain, PipeProtocol, StaticProtocol } from "../packages/contracts/src/inventory.js";
import { blockedPolicySteps } from "../packages/contracts/src/policy-order.js";
import { fail } from "./errors.js";

// Check submitted candidates only. Old inventory must remain readable and
// operators must be able to disable or remove a misconfigured protocol.
function check(label: string, policy?: ChannelPolicy) {
  const blocked = policy && blockedPolicySteps(policy);
  if (blocked) fail(400, `${label}策略的${blocked.message}`, "UNREACHABLE_POLICY_STEP");
}

export function checkSessionSteps(session: BgpSession) {
  if (!session.enabled) return;
  for (const family of ["ipv4", "ipv6"] as const) {
    const channel = session.channels[family];
    if (!channel.enabled) continue;
    const label = `${session.protocolName} ${family === "ipv4" ? "IPv4" : "IPv6"}`;
    check(label + " 导入", channel.importPolicy);
    check(label + " 导出", channel.exportPolicy);
  }
}

export function checkOspfSteps(domain: OspfDomain) {
  for (const config of domain.nodeConfigs) {
    if (!config.enabled) continue;
    for (const version of config.versions) {
      const label = `${config.nodeId} ${version}`;
      check(label + " 导入", config.importPolicies[version]);
      check(label + " 导出", config.exportPolicies[version]);
    }
  }
}

export function checkProtocolSteps(resource: KernelProtocol | PipeProtocol | StaticProtocol) {
  if (!resource.enabled) return;
  if ("ipv4" in resource) {
    for (const family of ["ipv4", "ipv6"] as const) {
      if (!resource[family]) continue;
      const label = "Kernel " + (family === "ipv4" ? "IPv4" : "IPv6");
      check(label + " 导入", resource.importPolicies?.[family] ?? resource.importPolicy);
      const entry = resource.exportPolicies?.[family];
      if (!entry || entry.mode === "visual") check(label + " 导出", entry?.policy ?? resource.exportPolicy);
    }
  } else if ("peerTable" in resource) {
    check("Pipe 导入", resource.importPolicy);
    check("Pipe 导出", resource.exportPolicy);
  } else check("Static 导入", resource.importPolicy);
}
