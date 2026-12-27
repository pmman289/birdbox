import { redactConfig } from "./secret-redaction.js";

export type DiffStyle = "spaced" | "compact" | "unified";
const MAX_DIFF_LINES = 1_000;
type Edit = { a: number; b: number; endA: number; endB: number };

/** A bounded Myers walk keeps separated insertions and small edits exact,
 * even in configurations with many repeated braces and policy lines. */
function shortestEdits(a: string[], b: string[], start: number, endA: number, endB: number): Edit[] | null {
  const limit = Math.min(512, endA + endB - 2 * start);
  if (Math.abs(endA - endB) > limit) return null;
  const origin = limit + 1;
  const furthest = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  furthest[origin + 1] = start;
  let budget = 2_000_000;
  for (let d = 0; d <= limit; d++) {
    trace.push(furthest.slice());
    for (let k = -d; k <= d; k += 2) {
      const slot = origin + k;
      const insert = k === -d || (k !== d && furthest[slot - 1]! < furthest[slot + 1]!);
      let x = insert ? furthest[slot + 1]! : furthest[slot - 1]! + 1;
      let y = x - k;
      while (x < endA && y < endB && a[x] === b[y]) {
        if (--budget === 0) return null;
        x++; y++;
      }
      furthest[slot] = x;
      if (x !== endA || y !== endB) continue;
      const result: Edit[] = [];
      for (let depth = d; depth > 0; depth--) {
        const previous = trace[depth]!;
        const offset = x - y, index = origin + offset;
        const down = offset === -depth || (offset !== depth && previous[index - 1]! < previous[index + 1]!);
        const diagonal = offset + (down ? 1 : -1);
        x = previous[origin + diagonal]!;
        y = x - diagonal;
        const nextX = x + (down ? 0 : 1), nextY = y + (down ? 1 : 0);
        const last = result.at(-1);
        if (last && last.a === nextX && last.b === nextY) {
          last.a = x; last.b = y;
        } else result.push({ a: x, b: y, endA: nextX, endB: nextY });
      }
      return result.reverse();
    }
  }
  return null;
}

// For large rewrites, use monotone line matches in linear time and space.
// Scan the shorter side first so arbitrarily large pure additions/deletions
// do not inflate the count on the other side.
function largeEdits(a: string[], b: string[], start: number, endA: number, endB: number): Edit[] {
  if (endA > endB) return largeEdits(b, a, start, endB, endA)
    .map(edit => ({ a: edit.b, b: edit.a, endA: edit.endB, endB: edit.endA }));
  const positions = new Map<string, number[]>();
  for (let j = endB - 1; j >= start; j--) {
    const line = b[j]!;
    const list = positions.get(line);
    if (list) list.push(j);
    else positions.set(line, [j]);
  }
  const edits: Edit[] = [];
  let x = start, y = start;
  for (let i = start; i < endA; i++) {
    const list = positions.get(a[i]!);
    if (!list) continue;
    while (list.length && list.at(-1)! < y) list.pop();
    const j = list.pop();
    if (j === undefined) continue;
    if (x < i || y < j) edits.push({ a: x, b: y, endA: i, endB: j });
    x = i + 1; y = j + 1;
  }
  if (x < endA || y < endB) edits.push({ a: x, b: y, endA, endB });
  return edits;
}

function changedRanges(a: string[], b: string[]) {
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (start < endA && start < endB && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  if (start === endA || start === endB) return [{ a: start, b: start, endA, endB }];
  return shortestEdits(a, b, start, endA, endB) ?? largeEdits(a, b, start, endA, endB);
}

export function configChanges(before: string, after: string, style: DiffStyle = "spaced") {
  if (before === after) return { changed: false, added: 0, removed: 0, unified: style === "spaced" ? "" : "无配置变化" };
  const a = before.split("\n"), b = after.split("\n");
  const edits = changedRanges(a, b);
  // Compare originals, but slice only the redacted documents. Secret
  // directives may precede a hunk by many lines.
  const oldText = redactConfig(before), newText = redactConfig(after);
  const original = oldText === before ? a : oldText.split("\n");
  const candidate = newText === after ? b : newText.split("\n");
  const context = style === "unified" ? 3 : 2;
  const separator = style === "spaced" ? " " : "";
  const lines = ["--- 当前配置", "+++ 候选配置"];
  let total = lines.length, added = 0, removed = 0;
  function append(source: string[], from: number, to: number, prefix: string) {
    total += to - from;
    for (let i = from; i < to && lines.length < MAX_DIFF_LINES; i++) lines.push(prefix + separator + source[i]);
  }
  for (let first = 0; first < edits.length;) {
    let last = first;
    while (last + 1 < edits.length && edits[last + 1]!.a - edits[last]!.endA <= 2 * context) last++;
    const head = edits[first]!, tail = edits[last]!;
    const x = Math.max(0, head.a - context), y = Math.max(0, head.b - context);
    const trailing = Math.min(context, a.length - tail.endA);
    // A lone hunk in a long file still needs coordinates so the browser
    // can expand unchanged leading and trailing configuration on demand.
    if (style === "unified" || x > 0 || tail.endA + trailing < a.length) {
      total++;
      if (lines.length < MAX_DIFF_LINES) lines.push(`@@ -${x + 1},${tail.endA - x + trailing} +${y + 1},${tail.endB - y + trailing} @@`);
    }
    let cursor = x;
    for (let index = first; index <= last; index++) {
      const edit = edits[index]!;
      append(original, cursor, edit.a, " ");
      append(original, edit.a, edit.endA, "-");
      append(candidate, edit.b, edit.endB, "+");
      added += edit.endB - edit.b;
      removed += edit.endA - edit.a;
      cursor = edit.endA;
    }
    append(original, cursor, cursor + trailing, " ");
    first = last + 1;
  }
  if (total > MAX_DIFF_LINES) lines.push(`…差异共 ${total} 行，完整配置见预览`);
  return { changed: true, added, removed, unified: lines.join("\n") };
}

export function configDiff(before: string, after: string, style?: DiffStyle): string {
  return configChanges(before, after, style).unified;
}
