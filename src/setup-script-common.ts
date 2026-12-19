import path from "node:path";
import type { NodeOnboardingRpkiRequirement } from "../packages/contracts/src/api.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { shellSingleQuote } from "../packages/contracts/src/setup-command.js";
import { ACTIVE_BIRD_INCLUDE_AWK } from "./bird-include.js";

export { shellSingleQuote };

export function setupPreamble(
  node: ManagedNode, rpkiRequirements: readonly NodeOnboardingRpkiRequirement[],
) {
  const directory = path.posix.dirname(node.generatedConfigPath);
  const includeLine = `include "${node.generatedConfigPath}";`;
  const rpkiPreflight = rpkiRequirements.length === 0 ? "" : `
RPKI_MISSING=0
${rpkiRequirements.map((requirement) => `if [ ! -r ${shellSingleQuote(requirement.path)} ]; then
  printf '%s\\n' ${shellSingleQuote(`全节点 RPKI 资源“${requirement.resourceLabel}”缺少 ${requirement.family.toUpperCase()} ROA 文件：${requirement.path}`)} >&2
  RPKI_MISSING=1
fi`).join("\n")}
if [ "$RPKI_MISSING" -ne 0 ]; then
  echo "请先部署并持续更新上述文件；若资源不适用于此节点，请在 Birdbox 中把 RPKI 作用域改为指定节点" >&2
  exit 1
fi
`;
  return {
    includeLine,
    script: `#!/bin/sh
set -eu
umask 077

MAIN_CONFIG='${node.mainConfigPath}'
GENERATED_CONFIG='${node.generatedConfigPath}'
CONFIG_DIR='${directory}'
SOCKET_PATH='${node.socketPath}'
INCLUDE_LINE='${includeLine}'

if [ "$(id -u)" -ne 0 ]; then
  echo "请使用 root 身份执行此脚本" >&2
  exit 1
fi
IS_OPENWRT=0
if [ -r /etc/openwrt_release ]; then
  IS_OPENWRT=1
fi
if [ "$IS_OPENWRT" -eq 1 ]; then
  case "$GENERATED_CONFIG" in
    /var/*|/tmp/*)
      echo "OpenWrt 的 /var 和 /tmp 位于内存盘，生成配置必须使用持久路径（建议 /etc/birdbox/generated.conf）" >&2
      exit 1
      ;;
  esac
fi
${rpkiPreflight}
test -f "$MAIN_CONFIG" || { echo "主配置不存在：$MAIN_CONFIG" >&2; exit 1; }
test -S "$SOCKET_PATH" || { echo "BIRD Socket 不存在：$SOCKET_PATH" >&2; exit 1; }
`,
  };
}

// The subshell isolates the rollback traps from download cleanup in the parent.
export const applyBirdInclude = `(
has_active_include() {
  awk -v target="$GENERATED_CONFIG" '${ACTIVE_BIRD_INCLUDE_AWK}' "$MAIN_CONFIG"
}

MAIN_BACKUP=''
restore_main_config() {
  if [ -n "$MAIN_BACKUP" ] && [ -f "$MAIN_BACKUP" ]; then
    cp -p "$MAIN_BACKUP" "$MAIN_CONFIG"
    rm -f "$MAIN_BACKUP"
    MAIN_BACKUP=''
  fi
}
trap 'restore_main_config' 0
trap 'restore_main_config; exit 1' 1 2 15

if ! has_active_include; then
  BACKUP_CANDIDATE=$(mktemp "$MAIN_CONFIG.birdbox.XXXXXX")
  if ! cp -p "$MAIN_CONFIG" "$BACKUP_CANDIDATE"; then
    rm -f "$BACKUP_CANDIDATE"
    echo "无法备份 BIRD 主配置" >&2
    exit 1
  fi
  MAIN_BACKUP="$BACKUP_CANDIDATE"
  printf '\\n%s\\n' "$INCLUDE_LINE" >> "$MAIN_CONFIG"
fi

if ! birdc -s "$SOCKET_PATH" 'configure check'; then
  restore_main_config
  echo "BIRD configure check 失败，主配置已恢复" >&2
  exit 1
fi
if ! birdc -s "$SOCKET_PATH" configure; then
  restore_main_config
  birdc -s "$SOCKET_PATH" configure >/dev/null 2>&1 || true
  echo "BIRD configure 失败，主配置已恢复" >&2
  exit 1
fi
if [ -n "$MAIN_BACKUP" ]; then
  rm -f "$MAIN_BACKUP" || true
  MAIN_BACKUP=''
fi
trap - 0 1 2 15
)`;
