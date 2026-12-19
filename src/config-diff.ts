import { redactConfig } from "./secret-redaction.js";

export type DiffStyle = "spaced" | "compact" | "unified";
const MAX_DIFF_LINES = 1_000;

/** Count the full changed region even when the displayed text has to be truncated. */
export function configChanges(before: string, after: string, style: DiffStyle = "spaced") {
  if (before === after) return { changed: false, added: 0, removed: 0, unified: style === "spaced" ? "" : "无配置变化" };
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (start < endA && start < endB && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const context = style === "unified" ? 3 : 2;
  const first = Math.max(0, start - context);
  const trailing = Math.min(context, a.length - endA);
  const lines = ["--- 当前配置", "+++ 候选配置"];
  if (style === "unified") lines.push(`@@ -${first + 1},${endA - first + trailing} +${first + 1},${endB - first + trailing} @@`);
  const separator = style === "spaced" ? " " : "";
  const added = endB - start;
  const removed = endA - start;
  const total = lines.length + (start - first) + added + removed + trailing;
  const append = (source: string[], from: number, to: number, prefix: string) => {
    for (let i = from; i < to && lines.length < MAX_DIFF_LINES; i++) lines.push(prefix + separator + source[i]);
  };
  // Compare the originals (a key-only change matters) but select lines from
  // the fully redacted versions, even when the secret keyword is far away.
  const oldText = redactConfig(before);
  const newText = redactConfig(after);
  const original = oldText === before ? a : oldText.split("\n");
  const candidate = newText === after ? b : newText.split("\n");
  append(original, first, start, " ");
  append(original, start, endA, "-");
  append(candidate, start, endB, "+");
  append(original, endA, endA + trailing, " ");
  if (total > MAX_DIFF_LINES) lines.push(`…差异共 ${total} 行，完整配置见预览`);
  return { changed: true, added, removed, unified: lines.join("\n") };
}

export function configDiff(before: string, after: string, style?: DiffStyle): string {
  return configChanges(before, after, style).unified;
}
