import { isIP, isIPv6 } from "node:net";
import type { PoolOptions } from "mysql2/promise";

interface IntegerBounds {
  minimum?: number;
  maximum?: number;
}

export function positiveInteger(
  value: unknown,
  label: string,
  { minimum = 1, maximum = Number.MAX_SAFE_INTEGER }: IntegerBounds = {},
): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${label} 必须是 ${minimum} 到 ${maximum} 之间的整数`);
  }
  return number;
}

function hostName(value: string): string {
  const host = value.slice(1, -1);
  return value.startsWith("[") && value.endsWith("]") && isIPv6(host) ? host : value;
}

function mysqlSocket(path: string): string {
  if (!path.startsWith("/") || path.endsWith("/") || path.includes("\0")) {
    throw new Error("MySQL socketPath 必须是单个绝对文件路径");
  }
  return path;
}

function databaseUrl(input: string): PoolOptions {
  let url: URL;
  let database: string, user: string, password: string;
  try {
    url = new URL(input);
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    // An invalid URL error from Node may retain the entire input, including
    // the password. Never pass the original error to startup diagnostics.
    throw new Error("BIRDBOX_DATABASE_URL 格式或百分号编码不合法");
  }
  if (url.protocol !== "mysql:") throw new Error("BIRDBOX_DATABASE_URL 必须使用 mysql://");
  if (!url.hostname || !database) throw new Error("BIRDBOX_DATABASE_URL 必须包含主机和数据库名");
  if ([...url.searchParams.keys()].some(key => /^(?:ssl|tls)/i.test(key))) {
    throw new Error("数据库 URL 不支持 TLS 参数，请单独设置 BIRDBOX_DB_SSL=true 或 false");
  }
  const sockets = url.searchParams.getAll("socketPath");
  if (sockets.length) {
    if (sockets.length !== 1) throw new Error("BIRDBOX_DATABASE_URL 的 socketPath 不可重复");
    return { socketPath: mysqlSocket(sockets[0]!), user, password, database };
  }
  return {
    host: hostName(url.hostname),
    port: positiveInteger(url.port || 3306, "MySQL 端口", { maximum: 65535 }),
    user, password, database,
  };
}

export function mysqlTlsEnabled(value: string | undefined): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error("BIRDBOX_DB_SSL 必须是 true 或 false");
}

export function mysqlTlsOptions(configuration: PoolOptions, enabled = false): PoolOptions["ssl"] {
  const { ssl, host = "localhost", socketPath } = configuration;
  if (!enabled && ssl === undefined) return undefined;
  // mysql2 passes servername to Node only for named hosts. For a socket or
  // IP literal, TLS could verify the fallback name instead of the endpoint.
  if (!host || host.trim() !== host || isIP(hostName(host)) || socketPath) {
    throw new Error("BIRDBOX_DB_SSL 需要与证书匹配的数据库主机名，请勿使用 IP 字面量或 socketPath");
  }
  if (typeof ssl === "string") throw new Error("MySQL TLS 需要显式证书选项，不支持未校验主机名的配置别名");
  return { ...ssl, rejectUnauthorized: true, verifyIdentity: true };
}

export function mysqlConfiguration(env: NodeJS.ProcessEnv): PoolOptions {
  if (env.BIRDBOX_DATABASE_URL) return databaseUrl(env.BIRDBOX_DATABASE_URL);
  const account = {
    user: env.BIRDBOX_DB_USER ?? "birdbox",
    password: env.BIRDBOX_DB_PASSWORD ?? "",
    database: env.BIRDBOX_DB_NAME ?? "birdbox",
  };
  if (env.BIRDBOX_DB_SOCKET_PATH) return { ...account, socketPath: mysqlSocket(env.BIRDBOX_DB_SOCKET_PATH) };
  return {
    ...account,
    host: hostName(env.BIRDBOX_DB_HOST ?? "127.0.0.1"),
    port: positiveInteger(env.BIRDBOX_DB_PORT ?? 3306, "MySQL 端口", { maximum: 65535 }),
  };
}
