import { SECRET_PLACEHOLDER } from "../packages/contracts/src/credential-fields.js";

const QUOTED_SECRET = /(\b(?:password|secret|bird private key|remote public key|(?:birdbox[_-])?(?:agent[_-]?|setup[_-]?|metrics[_-]?)?token|private[_-]?key|authorization|cookie)["']?[ \t]*(?:[:=][ \t]*)?)("(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=\r?$))|'(?:\\[^\r\n]|[^'\\\r\n])*(?:'|\\?(?=\r?$)))/gim;
const SETUP_PATH = /(\/api\/nodes\/setup-script\/)[^/?#\s"']+/gi;
const UNQUOTED_FIELD = /(\b(?:password|secret|(?:birdbox[_-])?(?:agent[_-]?|setup[_-]?|metrics[_-]?)?token|private[_ -]?key|shared[_ -]?secret|birdbox_session|authorization)["']?[ \t]*[:=][ \t]*)(?!["'\s])[^\s,;&"']+/gi;

/** BIRD accepts whitespace and comments between a directive and its literal.
 * Scan the complete config before the diff drops any of that context. Keep
 * line boundaries intact so the original change counts and ranges still apply. */
function redactBirdLiterals(text: string, multiline: boolean): string {
  // A comment or a quoted label may itself mention a password directive.
  // Consume those as whole tokens before looking for a credential value.
  const token = /#[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\b(password|secret|bird private key|remote public key)\b(?=[\s#]|\/\*)/gi;
  const gap = /\s+|#[^\r\n]*|\/\*[\s\S]*?\*\//y;
  const literal = multiline
    ? /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y
    : /"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'/y;
  const parts: string[] = [];
  let copied = 0;
  let word: RegExpExecArray | null;
  while ((word = token.exec(text))) {
    if (!word[1]) continue;
    gap.lastIndex = token.lastIndex;
    while (gap.exec(text)) token.lastIndex = gap.lastIndex;
    literal.lastIndex = token.lastIndex;
    const match = literal.exec(text);
    if (!match) continue;
    const quote = match[0][0]!;
    const hidden = match[0].replace(/[^\r\n]+/g, quote + SECRET_PLACEHOLDER + quote);
    parts.push(text.slice(copied, match.index), hidden);
    copied = token.lastIndex = literal.lastIndex;
  }
  if (!parts.length) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

function redactInline(text: string): string {
  return text.replace(QUOTED_SECRET, (_match, prefix: string, quoted: string) =>
    `${prefix}${quoted[0]}${SECRET_PLACEHOLDER}${quoted[0]}`);
}

export function redactConfig(text: string): string {
  return redactInline(redactBirdLiterals(text, true));
}

export function redactPath(path: string): string {
  return path.replace(SETUP_PATH, "$1:deliveryToken");
}

/** A diagnostic can contain several incomplete lines from independent errors.
 * Do not let an unfinished quote hide the next line's credential marker. */
export function redactDiagnostic(text: string): string {
  return redactPath(redactInline(redactBirdLiterals(text, false)))
    .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+/gi, "$1<redacted>")
    .replace(/(\b(?:bearer|basic)[ \t]+)[^\s,;'"&]+/gi, "$1<redacted>")
    .replace(UNQUOTED_FIELD, "$1<redacted>");
}
