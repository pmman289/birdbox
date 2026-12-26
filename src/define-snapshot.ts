import { isDeepStrictEqual } from "node:util";
import type { PolicyDefine } from "../packages/contracts/src/inventory.js";
import { normalizeDefine } from "./bird-policy-resources.js";
import { fail, record, type UnknownRecord } from "./errors.js";
import { normalizeIrrResolveRequest, type resolveIrrAsSet, type IrrResolveRequest } from "./irr-as-set.js";
import { previewHash } from "./preview-cache.js";

export function defineHash(resource: PolicyDefine): string {
  return previewHash(resource.type === "expression" ? resource : { ...resource, sync: undefined });
}

export function irrRequest(body: UnknownRecord): IrrResolveRequest {
  const source = body.entrySource == null ? body : record(body.entrySource, "IRR 参数不合法");
  const type = String(body.type ?? "").trim().toLowerCase();
  const family = type === "cidr6" ? 6 : type === "cidr4" || type === "cidr" ? 4 : Number(body.family ?? 4);
  if (family !== 4 && family !== 6) fail(400, "IRR 地址族必须是 IPv4 或 IPv6", "IRR_INVALID");
  return normalizeIrrResolveRequest({
    family,
    asSet: String(source.asSet ?? ""),
    server: String(source.server ?? "rr.ntt.net"),
    databases: Array.isArray(source.databases) ? source.databases : String(source.databases ?? "").split(","),
    prefixLimit: Number(source.prefixLimit ?? 10_000),
    allowMoreSpecific: source.allowMoreSpecific === true,
  });
}

/** Server-owned snapshot data must come from a prior accepted expansion or
 * from one fresh lookup. Review submission never performs an IRR lookup. */
export async function materializeDefine(
  input: UnknownRecord, previous: PolicyDefine | null | undefined, resolve: typeof resolveIrrAsSet, signal?: AbortSignal,
): Promise<PolicyDefine> {
  signal?.throwIfAborted();
  const source = input.entrySource == null ? {} : record(input.entrySource, "Define 条目来源不合法");
  if (source.kind !== undefined && typeof source.kind !== "string") fail(400, "Define 条目来源不合法");
  const type = String(input.type ?? "expression").trim().toLowerCase();
  if (type === "expression" || source.kind !== "irr-as-set") return normalizeDefine(input);

  // Normalize configuration and limits without trusting submitted entries.
  const seed = normalizeDefine({
    ...input, entries: [type === "cidr6" ? "2001:db8::/32" : "192.0.2.0/24"], sync: {},
  });
  if (seed.type === "expression" || seed.entrySource.kind !== "irr-as-set") fail(400, "IRR 条目来源不合法");
  const request = irrRequest({ type: seed.type, entrySource: seed.entrySource });
  const interval = seed.entrySource.refreshIntervalSeconds;
  if (input.refreshSnapshot !== true && previous && previous.type === seed.type
    && previous.entrySource.kind === "irr-as-set"
    && isDeepStrictEqual(irrRequest({ type: previous.type, entrySource: previous.entrySource }), request)) {
    const sync = { ...previous.sync };
    if (interval !== previous.entrySource.refreshIntervalSeconds) {
      sync.nextRefreshAt = new Date(Date.now() + interval * 1000).toISOString();
    }
    return normalizeDefine({ ...seed, entries: previous.entries, sync });
  }
  const result = await resolve(request, undefined, signal);
  signal?.throwIfAborted();
  const now = new Date();
  return normalizeDefine({
    ...seed, entries: result.entries,
    sync: {
      status: "ready", lastAttemptAt: now.toISOString(), lastSuccessAt: now.toISOString(),
      nextRefreshAt: new Date(now.getTime() + interval * 1000).toISOString(),
      error: null, contentHash: result.contentHash,
    },
  });
}
