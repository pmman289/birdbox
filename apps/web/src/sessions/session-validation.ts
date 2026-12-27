import type { AddressFamily, BgpOptions, Peer } from "@birdbox/contracts/inventory";
import { channelRequiresExtendedNextHop, type SessionDraft } from "./session-draft";
import { blockedPolicySteps } from "../../../../packages/contracts/src/policy-order.js";

export interface SessionInputProblem {
  field: string;
  message: string;
  family?: AddressFamily;
}

function isLinkLocal(address: string | null): boolean {
  return /^fe[89ab][\da-f]:/i.test(address?.trim() ?? "");
}

export function checkTimers(bgp: BgpOptions): SessionInputProblem | null {
  const hold = bgp.holdTime ?? 240;
  const keepalive = bgp.keepaliveTime ?? Math.floor(hold / 3);
  if (hold !== 0 && hold < 3) return { field: "holdTime", message: "Hold Time 必须为 0 或至少 3 秒" };
  if (keepalive > hold) return { field: "keepaliveTime", message: "Keepalive 不能大于 Hold Time" };
  if (bgp.minHoldTime !== null && bgp.minHoldTime > hold) return { field: "minHoldTime", message: "Min Hold 不能大于 Hold Time" };
  if (bgp.minKeepaliveTime !== null && bgp.minKeepaliveTime > keepalive) return { field: "minKeepaliveTime", message: "Min Keepalive 不能大于 Keepalive" };
  if ((bgp.errorWaitMin === null) !== (bgp.errorWaitMax === null)) {
    return { field: bgp.errorWaitMin === null ? "errorWaitMin" : "errorWaitMax", message: "错误等待时间必须同时填写下限和上限" };
  }
  if (bgp.errorWaitMin !== null && bgp.errorWaitMax !== null && bgp.errorWaitMin > bgp.errorWaitMax) {
    return { field: "errorWaitMax", message: "错误等待范围必须从小到大" };
  }
  return null;
}

/** Cross-field checks complement the controls' required/range checks and server validation. */
export function firstSessionProblem(value: SessionDraft, peer: Peer): SessionInputProblem | null {
  if (value.localAsn === null) return { field: "localAsn", message: "本地 ASN 不能为空" };
  if (value.localPort === null) return { field: "localPort", message: "本地端口不能为空" };
  if (!value.channels.ipv4.enabled && !value.channels.ipv6.enabled) return { field: "channels", message: "请至少启用 IPv4 或 IPv6 Channel" };
  const timerProblem = checkTimers(value.bgp);
  if (timerProblem) return timerProblem;
  if (value.bgp.connectionMode === "direct" && (isLinkLocal(peer.address) || isLinkLocal(value.localAddress))
    && !peer.address.includes("%") && !value.localAddress?.includes("%") && !value.bgp.interface) {
    return { field: "interface", message: "IPv6 Link-local 会话必须指定接口，或在地址中填写 %接口" };
  }
  for (const family of ["ipv4", "ipv6"] as const) {
    const channel = value.channels[family];
    if (!channel.enabled) continue;
    if (channelRequiresExtendedNextHop(peer, family) && value.bgp.capabilities === "off") {
      return { field: "capabilities", message: "IPv4 Channel 通过 IPv6 邻居传输时需要 BGP Capabilities 协商" };
    }
    if (!["default", "off"].includes(channel.nextHopKeep) && !["default", "off"].includes(channel.nextHopSelf)) {
      return { family, field: "nextHopSelf", message: "Next Hop Keep 与 Next Hop Self 不能同时启用" };
    }
    for (const policy of [channel.importPolicy, channel.exportPolicy]) {
      const blocked = value.enabled !== false && blockedPolicySteps(policy);
      if (blocked) return { family, field: "policyOrder", message: (family === "ipv4" ? "IPv4 " : "IPv6 ")
        + (policy === channel.importPolicy ? "导入" : "导出") + blocked.message };
      if (policy.mode === "custom" && !policy.filterId && !policy.inlineFilterSource?.trim()) {
        return { family, field: policy.inlineFilterSource == null ? "filterId" : "inlineFilter", message: "自定义策略必须选择 Filter 或编写当前项 Filter" };
      }
    }
    if (channel.exportPolicy.mode !== "custom" && channel.exportPolicy.formAction === "cidr" && !channel.exportDefineId) {
      return { family, field: "exportDefineId", message: "导出指定 CIDR 模式必须选择 CIDR Define" };
    }
  }
  return null;
}

export function fieldForMessage(message: string): string | null {
  const mappings: Array<[RegExp, string]> = [
    [/协议名称/, "protocolName"],
    [/Capabilities|跨地址族/, "capabilities"],
    [/本地地址|两端地址|地址族/, "localAddress"],
    [/本地 ASN|两端 ASN/, "localAsn"],
    [/本地端口/, "localPort"],
    [/IPv4 与 IPv6 Channel|至少启用/, "channels"],
    [/最小 Keepalive|Min Keepalive/, "minKeepaliveTime"],
    [/最小 Hold|Min Hold/, "minHoldTime"],
    [/Keepalive/, "keepaliveTime"],
    [/Hold Time/, "holdTime"],
    [/错误等待/, "errorWaitMin"],
    [/Multihop|连接方式/, "connectionMode"],
    [/接口|Interface/, "interface"],
    [/TCP MD5/, "password"],
    [/TCP-AO/, "aoKeys"],
    [/Function|Filter|导入策略|导出策略/, "channels"],
  ];
  return mappings.find(([pattern]) => pattern.test(message))?.[1] ?? null;
}
