import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipContent = promisify(gzip);
type Encoding = "br" | "gzip" | "identity";

/** Only public JS and CSS go through this negotiation. An explicit q=0
 * takes precedence over a wildcard. Identity remains the fallback. */
export function staticEncoding(header: string | undefined, size: number): Encoding | null {
  if (!header) return "identity";
  const weights = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [token, ...params] = part.trim().split(/\s*;\s*/);
    if (!token || !["br", "gzip", "identity", "*"].includes(token)) continue;
    const q = params.length ? Number(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params.join(";"))?.[1]) : 1;
    weights.set(token, Number.isFinite(q) ? q : 0);
  }
  const wildcard = weights.get("*");
  const identity = weights.get("identity") ?? (wildcard === 0 ? 0 : 1);
  if (size < 1024 && identity > 0) return "identity";
  const br = weights.get("br") ?? wildcard ?? 0;
  const gz = weights.get("gzip") ?? wildcard ?? 0;
  if (Math.max(br, gz) > 0 && Math.max(br, gz) >= (weights.get("identity") ?? 0)) {
    return br >= gz ? "br" : "gzip";
  }
  return identity > 0 ? "identity" : null;
}

interface Asset {
  content: Buffer;
  encoded?: Partial<Record<Exclude<Encoding, "identity">, Promise<Buffer>>>;
}

/** Concurrent first loads share the same work. The compressed versions
 * expire with the cached, uncompressed file when the build changes. */
export function staticBody(file: Asset, encoding: Encoding): Buffer | Promise<Buffer> {
  if (encoding === "identity") return file.content;
  const variants: NonNullable<Asset["encoded"]> = file.encoded ??= {};
  return variants[encoding] ??= (encoding === "br"
    ? brotli(file.content, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
    : gzipContent(file.content)).catch(error => {
    delete variants[encoding];
    throw error;
  });
}
