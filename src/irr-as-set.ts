import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { normalizeBirdPrefixPattern } from "./bird-prefix.js";
import { fail } from "./errors.js";
import { isIrrAsSetName, normalizeIrrAsSetName } from "./irr-name.js";
import { IRR_OUTPUT_LIMIT, runBgpq4 } from "./irr-process.js";
import { errorContext, logger } from "./logger.js";

export interface IrrResolveRequest {
  family: 4 | 6;
  asSet: string;
  server: string;
  databases: string[];
  prefixLimit: number;
  allowMoreSpecific: boolean;
}

export interface IrrResolveResult {
  entries: string[];
  contentHash: string;
  command: string[];
}

const MAX_PREFIXES = 100_000;
const PREFIX_ORDER = new Intl.Collator("en", { numeric: true });
const LIST_NAME = "birdbox_prefixes";

function invalid(message: string): never {
  fail(400, message, "IRR_INVALID");
}

function integerInput(value: unknown): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
}

function normalizeServer(value: unknown): string {
  if (typeof value !== "string") invalid("IRR Server 不合法");
  const server = value.trim().toLowerCase();
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9.-]{1,253})(?::([0-9]{1,5}))?$/.exec(server);
  if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) invalid("IRR Server 不合法");
  const host = match[1]!;
  const valid = host.startsWith("[") ? isIPv6(host.slice(1, -1))
    : /^[0-9.]+$/.test(host) ? isIPv4(host)
    : host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  if (!valid) invalid("IRR Server 不合法");
  return server;
}

export function normalizeIrrResolveRequest(value: IrrResolveRequest): IrrResolveRequest {
  if (!value || typeof value !== "object") invalid("IRR 参数不合法");
  const family = integerInput(value.family);
  if (family !== 4 && family !== 6) invalid("IRR 地址族必须是 IPv4 或 IPv6");
  if (typeof value.asSet !== "string" || !isIrrAsSetName(value.asSet)) invalid("AS-SET 名称不合法");
  const asSet = normalizeIrrAsSetName(value.asSet);
  const server = normalizeServer(value.server ?? "rr.ntt.net");
  const databases: string[] = [];
  const sources = value.databases ?? [];
  if (!Array.isArray(sources)) invalid("IRR Database 列表不合法");
  for (const item of sources) {
    if (typeof item !== "string") invalid("IRR Database 列表不合法");
    const database = item.trim().toUpperCase();
    if (!database) continue;
    if (databases.length >= 32 || !/^[A-Z0-9_-]{1,32}$/.test(database)) invalid("IRR Database 列表不合法");
    databases.push(database);
  }
  const prefixLimit = integerInput(value.prefixLimit);
  if (!Number.isSafeInteger(prefixLimit) || prefixLimit < 1 || prefixLimit > MAX_PREFIXES) invalid(`前缀上限必须是 1 到 ${MAX_PREFIXES} 之间的整数`);
  return { family, asSet, server, databases, prefixLimit, allowMoreSpecific: value.allowMoreSpecific === true };
}

function prefixList(output: string): unknown[] {
  if (Buffer.byteLength(output) > IRR_OUTPUT_LIMIT) invalid("bgpq4 输出超过 16 MiB 安全上限");
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { invalid("bgpq4 返回了无法解析的 JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid("bgpq4 JSON 中缺少前缀列表");
  const root = parsed as Record<string, unknown>;
  // Older wrappers rename the only list. Never guess among unrelated arrays.
  const list = Object.hasOwn(root, LIST_NAME) ? root[LIST_NAME]
    : Object.keys(root).length === 1 ? Object.values(root)[0] : undefined;
  if (!Array.isArray(list)) invalid("bgpq4 JSON 中缺少前缀列表");
  return list;
}

function snapshot(output: string, request: IrrResolveRequest, command: string[]): IrrResolveResult {
  const unique = new Set<string>();
  for (const item of prefixList(output)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) invalid("bgpq4 返回了非法前缀条目");
    const { prefix, exact } = item as Record<string, unknown>;
    if (typeof prefix !== "string" || prefix.length > 64 || !/^[0-9a-f:.]+\/[0-9]{1,3}$/i.test(prefix) || exact !== true) {
      invalid("bgpq4 返回了非精确前缀");
    }
    const cidr = normalizeBirdPrefixPattern(prefix, request.family);
    unique.add(request.allowMoreSpecific ? cidr + "+" : cidr);
    if (unique.size > request.prefixLimit) invalid(`AS-SET 展开结果超过用户设置的 ${request.prefixLimit} 条上限`);
  }
  if (!unique.size) invalid("AS-SET 没有展开出任何前缀，继续保留旧快照");
  const entries = [...unique].sort(PREFIX_ORDER.compare);
  return { entries, contentHash: createHash("sha256").update(entries.join("\n")).digest("hex"), command };
}

export function parseBgpq4Json(output: string, request: IrrResolveRequest): IrrResolveResult {
  return snapshot(output, normalizeIrrResolveRequest(request), []);
}

export function createIrrResolver(run = runBgpq4) {
  let active = 0;
  return async function resolve(requestInput: IrrResolveRequest, timeoutMs = 45_000, signal?: AbortSignal): Promise<IrrResolveResult> {
    signal?.throwIfAborted();
    const request = normalizeIrrResolveRequest(requestInput);
    const { asSet, family, server, databases } = request;
    const args = ["-h", server];
    if (databases.length) args.push("-S", databases.join(","));
    args.push(family === 4 ? "-4" : "-6", "-j", "-l", LIST_NAME, asSet);
    // Each expansion can retain up to 16 MiB before decoding. Reject excess
    // work without creating unbounded queues or advancing refresh timestamps.
    if (active >= 4) fail(503, "IRR 展开任务繁忙，请稍后重试", "IRR_BUSY");
    const startedAt = Date.now();
    logger.info("开始展开 IRR AS-SET", { asSet, family, server, timeoutMs });
    active++;
    try {
      const output = await run(args, timeoutMs, signal);
      signal?.throwIfAborted();
      const result = snapshot(output, request, ["bgpq4", ...args]);
      logger.info("IRR AS-SET 展开完成", { asSet, family, entries: result.entries.length, durationMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      logger.error("IRR AS-SET 展开失败", { asSet, family, durationMs: Date.now() - startedAt, ...errorContext(error) });
      throw error;
    } finally {
      active--;
    }
  };
}

export const resolveIrrAsSet = createIrrResolver();
