export function routeAddress(value: string): { family: "ipv4" | "ipv6"; address: string } | null {
  if (value.includes("%")) {
    const [base, scope, ...rest] = value.split("%");
    if (!base || !scope || rest.length || !/^[A-Za-z0-9_.:@-]{1,80}$/.test(scope)) return null;
    const parsed = routeAddress(base);
    if (!parsed || parsed.family !== "ipv6" || !/^fe[89ab][0-9a-f]:/i.test(parsed.address)) return null;
    return { ...parsed, address: parsed.address + "%" + scope };
  }
  if (value.includes(":") && /^[a-f\d:.]+$/i.test(value)) {
    try {
      return { family: "ipv6" as const, address: new URL("http://[" + value + "]/").hostname.slice(1, -1) };
    } catch { return null; }
  }
  const bytes = value.split(".");
  return bytes.length === 4 && bytes.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
    ? { family: "ipv4" as const, address: value } : null;
}

// Work with canonical, validated addresses. Keep the IPv6 scope only on
// single-address lookups. Prefix rules never contain a scoped network.
function binary(address: string) {
  if (!address.includes(":")) return address.split(".").map(x => Number(x).toString(2).padStart(8, "0")).join("");
  const [head, tail] = address.split("::");
  const first = head ? head.split(":") : [], last = tail ? tail.split(":") : [];
  const words = [...first, ...Array<string>(8 - first.length - last.length).fill("0"), ...last];
  return words.map(x => parseInt(x, 16).toString(2).padStart(16, "0")).join("");
}

function toAddress(bits: string) {
  if (bits.length === 32) return bits.match(/.{8}/g)!.map(x => parseInt(x, 2)).join(".");
  const groups = bits.match(/.{16}/g)!.map(x => parseInt(x, 2).toString(16));
  return new URL("http://[" + groups.join(":") + "]/").hostname.slice(1, -1);
}

export function diagnosisTarget(value: string) {
  const [ip, length, ...rest] = value.trim().split("/");
  const parsed = routeAddress(ip ?? "");
  if (!parsed || rest.length) return null;
  if (length === undefined) return { ...parsed, prefix: null };
  if (parsed.address.includes("%") || !/^(0|[1-9]\d{0,2})$/.test(length)) return null;
  const bits = binary(parsed.address);
  if (Number(length) > bits.length) return null;
  const address = toAddress(bits.slice(0, Number(length)).padEnd(bits.length, "0"));
  return { family: parsed.family, address, prefix: address + "/" + length };
}

/** Compare just the saved prefix set. This cannot evaluate functions,
 * filter code, BGP selection, or a remote peer's import policy. */
export function prefixMembership(prefix: string, entries: readonly string[]) {
  const target = diagnosisTarget(prefix);
  if (!target?.prefix) return { status: "unknown" as const };
  if (entries.includes(target.prefix)) return { status: "match" as const, entry: target.prefix };
  const bits = binary(target.address), len = Number(target.prefix.split("/")[1]);
  let incomplete = false;
  for (const entry of entries) {
    const rule = /^([^/]+)\/(\d{1,3})(?:([+-])|\{(\d{1,3}),(\d{1,3})\})?$/.exec(entry);
    if (!rule) { incomplete = true; continue; }
    const size = Number(rule[2]);
    const low = rule[3] === "-" ? 0 : Number(rule[4] ?? size);
    const high = rule[3] === "+" ? bits.length : Number(rule[5] ?? size);
    if (size > bits.length || high > bits.length || high < low) { incomplete = true; continue; }
    if (len < low || len > high) continue;
    const base = routeAddress(rule[1]!);
    if (!base || base.family !== target.family || base.address.includes("%")) { incomplete = true; continue; }
    const common = Math.min(size, len);
    if (bits.startsWith(binary(base.address).slice(0, common))) return { status: "match" as const, entry };
  }
  return { status: incomplete ? "unknown" as const : "miss" as const };
}
