import type { BirdExtension } from "../packages/contracts/src/inventory.js";
import { SECRET_PLACEHOLDER } from "../packages/contracts/src/credential-text.js";
import { assertValidation, normalizeId } from "./bird-normalize-common.js";
import { record } from "./errors.js";
import { redactConfig, redactDiagnostic } from "./secret-redaction.js";

const forbidden = new Set(["include", "cli", "filename", "password", "passwords", "secret", "key", "mrtdump"]);
const fields = ["nodeId", "preamble", "epilogue", "bfdBody"];

/** Use the BIRD 2 lexical boundaries, notably literal backslashes inside
 * double quotes and apostrophes around symbols. Neither comments nor strings
 * may consume a declaration generated after this fragment. The target BIRD
 * parser remains the authority for the grammar and available modules. */
function checkedSource(input: unknown, label: string, max: number): string {
  assertValidation(typeof input === "string" && Buffer.byteLength(input) <= max,
    label + "必须为文本，最多 " + (max / 1024) + " KiB");
  const text = input.replace(/\r\n?/g, "\n").trim();
  assertValidation(!/[\x00-\x08\x0b-\x1f\x7f]/.test(text), label + "含有控制字符");
  assertValidation(!text.includes(SECRET_PLACEHOLDER) && redactConfig(text) === text && redactDiagnostic(text) === text,
    label + "含有凭据或占位符，请使用对应资源的凭据字段");
  let depth = 0;
  let nextLogTarget = false;
  const token = /[A-Za-z_][A-Za-z0-9_]*/y;
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\n") { i++; continue; }
    if (ch === "#") {
      const end = text.indexOf("\n", i + 1);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      assertValidation(end !== -1 && !text.slice(i + 2, end).includes("/*"), label + "含有未闭合或嵌套注释");
      i = end + 2;
      continue;
    }
    let word: string;
    if (ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1);
      assertValidation(end > i && !text.slice(i + 1, end).includes("\n"), label + "含有未闭合的引号");
      word = ch === "'" ? text.slice(i + 1, end) : "";
      i = end + 1;
    } else {
      token.lastIndex = i;
      word = token.exec(text)?.[0] ?? "";
      if (!word) {
        if (ch === "{") depth++;
        if (ch === "}") depth--;
        assertValidation(depth >= 0 && depth <= 64, label + "的花括号不匹配或嵌套过深");
      }
      i += word.length || 1;
    }
    word = word.toLowerCase();
    if (nextLogTarget) assertValidation(word === "syslog" || word === "stderr", label + "的日志目标仅支持 syslog 或 stderr");
    nextLogTarget = word === "log";
    assertValidation(!forbidden.has(word), label + "不能声明外部文件、控制通道或凭据（" + word + "）");
  }
  assertValidation(depth === 0 && !nextLogTarget, label + "未完整结束");
  return text;
}

export function normalizeBirdExtension(value: unknown): BirdExtension {
  const input = record(value, "原生 BIRD 配置格式不正确");
  assertValidation(Object.keys(input).every(key => fields.includes(key)), "原生 BIRD 配置包含未知字段");
  return {
    nodeId: normalizeId(input.nodeId, "节点 ID"),
    preamble: checkedSource(input.preamble, "前置声明", 64 * 1024),
    epilogue: checkedSource(input.epilogue, "后置协议", 128 * 1024),
    bfdBody: checkedSource(input.bfdBody, "BFD 参数", 16 * 1024),
  };
}

export function hasBirdExtension(extension: BirdExtension) {
  return !!(extension.preamble || extension.epilogue || extension.bfdBody);
}

export function emptyBirdExtension(nodeId: string): BirdExtension {
  return { nodeId, preamble: "", epilogue: "", bfdBody: "" };
}
