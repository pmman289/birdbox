import path from "node:path";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { assertValidation } from "./bird-normalize-common.js";

const AGENT_FILES = new Set([
  "/etc/birdbox/agent.env", "/etc/birdbox-agent.env", "/usr/local/bin/birdbox-agent", "/usr/local/bin/birdbox-agent.prev",
  "/etc/init.d/birdbox-agent", "/etc/systemd/system/birdbox-agent.service",
  "/etc/birdbox/source-policy-rules.json", "/etc/birdbox-source-policy-rules.json",
  "/etc/birdbox/source-policy-rules.json.transaction", "/etc/birdbox-source-policy-rules.json.transaction",
]);
const TRANSACTION_SUFFIXES = new Set([
  ".candidate", ".switch", ".rollback", ".rollback.id", ".rollback.json", ".rollback.missing",
  ".rollback.closed", ".birdbox.lock", ".birdbox.busy",
  ".rollback.switch", ".recovery", ".recovery.missing", ".recovery.switch",
]);

export function managedFile(file: string, generated: string): boolean {
  if (file === generated) return true;
  if (file.startsWith(generated + ".birdbox.lock/") || file.startsWith(generated + ".birdbox.busy/")) return true;
  if (file.startsWith(generated) && TRANSACTION_SUFFIXES.has(file.slice(generated.length))) return true;
  const relative = path.posix.relative(path.posix.dirname(generated), file);
  const resource = /^resources\/define_[A-Za-z_][A-Za-z0-9_]*\.conf(.*)$/.exec(relative);
  if (resource) return !resource[1] || TRANSACTION_SUFFIXES.has(resource[1]);
  const version = /^(.+)\.[0-9a-f]{16}\.conf(?:\.tmp)?$/.exec(relative)?.[1];
  return !!version && (version === "versions/" + path.posix.basename(generated)
    || /^resources\/versions\/define_[A-Za-z_][A-Za-z0-9_]*$/.test(version));
}

/** Check when installing or writing, so an older invalid node can still be
 * listed and removed. The controller owns candidate and backup names too. */
export function validateManagedPaths(node: ManagedNode): void {
  const { mainConfigPath: main, generatedConfigPath: generated, socketPath: socket } = node;
  const paths = [main, generated, socket];
  assertValidation(new Set(paths).size === paths.length && !paths.some(value => value.endsWith("/")),
    "主配置、生成配置和 Socket 必须使用不同的文件路径");
  assertValidation(node.transport !== "agent" || !paths.some(value => AGENT_FILES.has(value)),
    "BIRD 配置和 Socket 不能使用 Agent 的安装或状态文件路径");
  assertValidation(!managedFile(main, generated) && !managedFile(socket, generated),
    "BIRD 主配置和 Socket 不能占用 Birdbox 的候选、备份或资源文件路径");
}

const STRIP_BIRD_COMMENTS_AWK = `
BEGIN {
  quote = sprintf("%c", 34)
  backslash = sprintf("%c", 92)
}
function strip_comments(source, output, cursor, character, pair, quoted, escaped, ending) {
  output = ""
  path_start = 0
  for (cursor = 1; cursor <= length(source);) {
    character = substr(source, cursor, 1)
    pair = substr(source, cursor, 2)
    if (in_block_comment) {
      ending = index(substr(source, cursor), "*/")
      if (!ending) return output
      cursor += ending + 1
      in_block_comment = 0
      continue
    }
    if (quoted) {
      output = output character
      if (escaped) escaped = 0
      else if (character == backslash) escaped = 1
      else if (character == quote) quoted = 0
      cursor += 1
      continue
    }
    if (character == quote) {
      if (output ~ /^[[:space:]]*include[[:space:]]+$/) path_start = cursor
      quoted = 1
      output = output character
      cursor += 1
      continue
    }
    if (pair == "/*") {
      in_block_comment = 1
      cursor += 2
      continue
    }
    if (pair == "//" || character == "#") break
    output = output character
    cursor += 1
  }
  return output
}
`.trim();

/** Match exact active directives. Replacement is optional for onboarding checks. */
export const ACTIVE_BIRD_INCLUDE_AWK = `${STRIP_BIRD_COMMENTS_AWK}
BEGIN {
  if (target != "") paths[target] = 1
  if (targets != "") {
    count = split(targets, names, " ")
    for (i = 1; i <= count; i++) paths[names[i]] = 1
  }
}
{
  line = strip_comments($0)
  if (line ~ /^[[:space:]]*include[[:space:]]+"/) {
    sub(/^[[:space:]]*include[[:space:]]+"/, "", line)
    ending = index(line, quote)
    name = substr(line, 1, ending - 1)
    suffix = substr(line, ending + 1)
    if (ending && (name in paths) && suffix ~ /^[[:space:]]*;[[:space:]]*$/) {
      seen[name] = 1
      if (replacement != "" || targets != "") {
        value = replacement != "" ? replacement : name ".candidate"
        $0 = substr($0, 1, path_start) value substr($0, path_start + length(name) + 1)
      }
    }
  }
  if (replacement != "" || targets != "") print
}
END {
  for (name in paths) if (!(name in seen)) exit 1
  if (target == "" && targets == "") exit 1
}
`.trim();

// Include deployments rely on the host's interface discovery protocol. Keep
// this check comment-aware so a commented example cannot satisfy onboarding.
export const ACTIVE_BIRD_DEVICE_AWK = `${STRIP_BIRD_COMMENTS_AWK}
{
  line = strip_comments($0)
  sub(/^[[:space:]]*/, "", line)
  if (line ~ /^protocol[[:space:]]+device([[:space:]]|$)/) found = 1
}
END { exit found ? 0 : 1 }
`.trim();

const ACTIVE_BIRD_DEVICE_ERROR = "BIRD 主配置缺少活动 protocol device 协议。OSPF/接口发现需要 protocol device，请在主配置中添加 protocol device { }; 后重新预检。";

export function activeDeviceCheckCommand(mainConfigPath: string): string {
  return `awk '${ACTIVE_BIRD_DEVICE_AWK}' '${mainConfigPath}' || { echo '${ACTIVE_BIRD_DEVICE_ERROR}' >&2; exit 1; }`;
}

export function includeChecks(node: ManagedNode): string[] {
  return [
    `awk -v target='${node.generatedConfigPath}' '${ACTIVE_BIRD_INCLUDE_AWK}' '${node.mainConfigPath}' || { echo 'BIRD 主配置缺少活动 Include：${node.generatedConfigPath}' >&2; exit 1; }`,
    activeDeviceCheckCommand(node.mainConfigPath),
  ];
}
