import type { BirdProtocol } from "@birdbox/contracts/bird-operations";
import type { IconName } from "../shared/UiIcon.vue";

export const sections = [
  ["protocols", "运行协议", "activity"],
  ["routes", "路由查询", "routes"],
  ["diagnostics", "诊断工具", "settings2"],
  ["service", "服务与日志", "server"],
  ["config", "受管配置", "policy"],
  ["history", "历史版本", "clock"],
  ["fleet", "批量巡检", "grid"],
] as const satisfies readonly (readonly [string, string, IconName])[];

export type BirdSection = typeof sections[number][0];

export function protocolState(item: BirdProtocol) {
  if (item.disabled) return "disabled";
  if (item.state !== "up") return "attention";
  if (/^(BGP|RPKI)$/i.test(item.type) && !/^Established\b/i.test(item.info)) return "attention";
  if (item.channels.some(c => c.state && !/^up\b/i.test(c.state))) return "attention";
  return "up";
}

export const stateNames = { up: "正常", disabled: "已停用", attention: "需关注" } as const;

export function daemonInfo(status: string) {
  return {
    version: /^BIRD\s+(\S+)/mi.exec(status)?.[1],
    router: /^Router ID is\s+(\S+)/mi.exec(status)?.[1],
    boot: /^Last reboot on[ \t]+(.+)$/mi.exec(status)?.[1],
    loaded: /^Last reconfiguration on[ \t]+(.+)$/mi.exec(status)?.[1],
    running: /Daemon is up and running/i.test(status),
    unconfirmed: /Configuration unconfirmed/i.test(status),
  };
}

export function count(n: number | null) {
  return n === null ? "—" : n.toLocaleString("zh-CN");
}

export function compactArgs(values: Record<string, string | boolean | undefined>): Record<string, string> {
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    const raw = typeof value === "string" ? value.trim() : value ? "yes" : "";
    if (raw) args[key] = raw;
  }
  return args;
}
