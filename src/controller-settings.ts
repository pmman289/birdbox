import { isIPv6 } from "node:net";
import path from "node:path";

function integer(value: string | undefined, key: string, defaultValue: number, min: number, max: number): number {
  if (value === undefined) return defaultValue;
  const number = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${key} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return number;
}

function listenHost(value = "0.0.0.0"): string {
  const host = value.trim();
  if (host.startsWith("[") && host.endsWith("]") && isIPv6(host.slice(1, -1))) return host.slice(1, -1);
  if (!host || (!isIPv6(host) && /[\s\0:/@?#\\[\]]/.test(host))) throw new Error("BIRDBOX_HOST 不合法");
  return host;
}

function proxySetting(value: string | undefined, warnings: string[]): boolean | string {
  const proxy = value?.trim();
  if (!proxy || proxy === "false" || proxy === "0") return false;
  if (proxy === "true") return true;
  // Keep numeric settings fail-closed, matching Fastify. A hop count does
  // not identify the immediate peer that supplied the forwarded headers.
  if (/^\d+$/.test(proxy)) {
    warnings.push("BIRDBOX_TRUST_PROXY 仅设置跳数时将忽略转发头，请指定可信代理 IP 或 CIDR");
    return false;
  }
  return proxy;
}

export function parsePublicUrl(value: string): { url: URL; loopback: boolean } {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("BIRDBOX_PUBLIC_URL 必须是完整的 http(s):// URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("BIRDBOX_PUBLIC_URL 只支持 http 或 https");
  if (url.username || url.password || /[\r\n\t?#]/.test(value)) throw new Error("BIRDBOX_PUBLIC_URL 不能包含凭据、控制符、查询或片段");
  if (["0.0.0.0", "[::]"].includes(url.hostname)) throw new Error("BIRDBOX_PUBLIC_URL 不能使用监听地址 0.0.0.0/::");
  const loopback = /^(127\.|localhost\.?$|\[::1\]$|\[::ffff:7f[\da-f]{2}:)/.test(url.hostname);
  return { url, loopback };
}

function normalizePublicUrl(value: string, warnings: string[]): string {
  const { url, loopback } = parsePublicUrl(value);
  if (loopback) warnings.push("BIRDBOX_PUBLIC_URL 指向回环地址，远端 Agent 将无法连接");
  else if (url.protocol === "http:") warnings.push("BIRDBOX_PUBLIC_URL 使用明文 HTTP，生产环境请使用 HTTPS");
  return url.toString().replace(/\/+$/, "");
}

/** Validate before initializing storage, creating an SSH identity or opening a listener. */
export function controllerSettings(root: string, env: NodeJS.ProcessEnv) {
  const warnings: string[] = [];
  const host = listenHost(env.BIRDBOX_HOST);
  const port = integer(env.BIRDBOX_PORT, "BIRDBOX_PORT", 3000, 1, 65535);
  const hostForUrl = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : isIPv6(host) ? `[${host}]` : host;
  const publicUrl = normalizePublicUrl(env.BIRDBOX_PUBLIC_URL ?? `http://${hostForUrl}:${port}`, warnings);
  const trustProxy = proxySetting(env.BIRDBOX_TRUST_PROXY, warnings);
  const secure = env.BIRDBOX_SECURE_COOKIE;
  if (secure && secure !== "true" && secure !== "false") throw new Error("BIRDBOX_SECURE_COOKIE 必须是 true 或 false");
  const secureCookieSetting = secure ? secure === "true" : publicUrl.startsWith("https://") ? true : null;
  const dataDirectory = env.BIRDBOX_DATA_DIR ?? path.join(root, "data");
  const controllerSshDirectory = path.join(dataDirectory, "ssh");
  return {
    host, port, publicUrl, trustProxy, secureCookieSetting, dataDirectory, controllerSshDirectory, warnings,
    production: env.NODE_ENV === "production",
    publicDirectory: path.join(root, "public"),
    nodesPath: env.BIRDBOX_NODES_FILE ?? path.join(root, "config", "nodes.json"),
    controllerSshKeyPath: env.BIRDBOX_SSH_KEY_PATH ?? path.join(controllerSshDirectory, "id_ed25519"),
    controllerKnownHostsPath: env.BIRDBOX_KNOWN_HOSTS_PATH ?? path.join(controllerSshDirectory, "known_hosts"),
    shutdownTimeoutMs: integer(env.BIRDBOX_SHUTDOWN_TIMEOUT_MS, "BIRDBOX_SHUTDOWN_TIMEOUT_MS", 1_800_000, 30_000, 1_800_000),
    irrSchedulerIntervalMs: integer(env.BIRDBOX_IRR_SCHEDULER_INTERVAL_MS, "BIRDBOX_IRR_SCHEDULER_INTERVAL_MS", 60_000, 250, 3_600_000),
    metricsToken: env.BIRDBOX_METRICS_TOKEN?.trim() || null,
    setupToken: env.BIRDBOX_SETUP_TOKEN?.trim() || null,
    agentBinaryPath: env.BIRDBOX_AGENT_BINARY_PATH ?? (env.NODE_ENV === "production"
      ? "/usr/local/lib/birdbox-agent" : path.join(root, "agent", "bin", "birdbox-agent")),
  };
}
