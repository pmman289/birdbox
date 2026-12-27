type Tone = "comment" | "keyword" | "value" | "address" | "literal";
export interface ConfigFragment { text: string; tone?: Tone }

const directives = new Set([
  "protocol", "bgp", "ipv4", "ipv6", "local", "neighbor", "port", "as", "table", "source",
  "address", "import", "export", "filter", "where", "if", "then", "else", "return", "include",
  "description", "password", "multihop", "direct", "passive", "bfd", "router", "id", "vrf",
  "interface", "next", "hop", "hold", "keepalive", "time", "limit", "action", "preference",
]);
const values = new Set(["accept", "reject", "all", "none", "on", "off", "yes", "no", "true", "false"]);
const words = /#[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|[\w.:]+(?:\/\d+)?/g;

function toneFor(word: string): Tone | undefined {
  if (word.startsWith("#") || word.startsWith("/*")) return "comment";
  if (word.startsWith('"') || word.startsWith("'")) return "literal";
  if (directives.has(word)) return "keyword";
  if (values.has(word) || /^\d+$/.test(word)) return "value";
  if (word.includes(":") || /^\d+\.\d+\.\d+\.\d+/.test(word)) return "address";
}

/** Only decorate the supplied text. Bound DOM work even on large filter blocks. */
export function configFragments(source: string): ConfigFragment[] {
  const plain = [{ text: source }];
  if (source.length > 64 * 1024) return plain;
  const parts: ConfigFragment[] = [];
  let cursor = 0;
  for (const match of source.matchAll(words)) {
    const text = match[0];
    const tone = toneFor(text);
    if (!tone) continue;
    if (parts.length >= 2000) return plain;
    if (cursor < match.index) parts.push({ text: source.slice(cursor, match.index) });
    parts.push({ text, tone });
    cursor = match.index + text.length;
  }
  if (cursor < source.length) parts.push({ text: source.slice(cursor) });
  return parts;
}
