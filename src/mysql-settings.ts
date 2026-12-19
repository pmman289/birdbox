import { isIPv6 } from "node:net";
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
  const sockets = url.searchParams.getAll("socketPath");
  if (sockets.length) {
    const socketPath = sockets[0]!;
    if (sockets.length !== 1 || !socketPath.startsWith("/") || socketPath.endsWith("/") || socketPath.includes("\0")) {
      throw new Error("BIRDBOX_DATABASE_URL 的 socketPath 必须是单个绝对文件路径");
    }
    return { socketPath, user, password, database };
  }
  return {
    host: hostName(url.hostname),
    port: positiveInteger(url.port || 3306, "MySQL 端口", { maximum: 65535 }),
    user, password, database,
  };
}

export function mysqlConfiguration(env: NodeJS.ProcessEnv): PoolOptions {
  if (env.BIRDBOX_DATABASE_URL) return databaseUrl(env.BIRDBOX_DATABASE_URL);
  return {
    host: hostName(env.BIRDBOX_DB_HOST ?? "127.0.0.1"),
    port: positiveInteger(env.BIRDBOX_DB_PORT ?? 3306, "MySQL 端口", { maximum: 65535 }),
    user: env.BIRDBOX_DB_USER ?? "birdbox",
    password: env.BIRDBOX_DB_PASSWORD ?? "",
    database: env.BIRDBOX_DB_NAME ?? "birdbox",
  };
}
