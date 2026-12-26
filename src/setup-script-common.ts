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
set +x
set -eu
umask 077

MAIN_CONFIG=${shellSingleQuote(node.mainConfigPath)}
GENERATED_CONFIG=${shellSingleQuote(node.generatedConfigPath)}
CONFIG_DIR=${shellSingleQuote(directory)}
SOCKET_PATH=${shellSingleQuote(node.socketPath)}
INCLUDE_LINE=${shellSingleQuote(includeLine)}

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
if command -v flock >/dev/null 2>&1; then
  exec 9< "$MAIN_CONFIG"
  flock -n 9 || { echo "另一个安装正在使用 $MAIN_CONFIG，请稍后重试" >&2; exit 1; }
fi
`,
  };
}

// The caller owns the exit trap and commits only after its service or SSH
// key has been published. Keep the backup if restoring the file itself fails.
export const birdIncludeTransaction = `has_active_include() {
  awk -v target="$GENERATED_CONFIG" '${ACTIVE_BIRD_INCLUDE_AWK}' "$MAIN_CONFIG"
}

MAIN_BACKUP=''
RELOAD_REQUIRED=0
restore_main_config() {
  if [ -z "$MAIN_BACKUP" ]; then return 0; fi
  if ! cp -p "$MAIN_BACKUP" "$MAIN_CONFIG"; then
    echo "恢复 BIRD 主配置失败，请从 $MAIN_BACKUP 手动恢复" >&2
    return 1
  fi
  if [ "$RELOAD_REQUIRED" -eq 1 ] && ! birdc -s "$SOCKET_PATH" configure >/dev/null 2>&1; then
    echo "BIRD 主配置已还原，但重新加载失败。备份保留在 $MAIN_BACKUP" >&2
    return 1
  fi
  rm -f "$MAIN_BACKUP" || echo "请清理旧配置备份 $MAIN_BACKUP" >&2
  MAIN_BACKUP=''
}

apply_bird_include() {
  if has_active_include; then
    :
  else
    [ "$?" -eq 1 ] || { echo "无法检查 BIRD 主配置" >&2; return 1; }
    if [ "\${1:-}" = existing ]; then
      echo "旧运行实例缺少已准备的 Include，请先恢复拆分后的主配置" >&2
      return 1
    fi
    BACKUP_CANDIDATE=$(mktemp "$MAIN_CONFIG.birdbox.XXXXXX")
    if ! cp -p "$MAIN_CONFIG" "$BACKUP_CANDIDATE"; then
      rm -f "$BACKUP_CANDIDATE"
      echo "无法备份 BIRD 主配置" >&2
      return 1
    fi
    MAIN_BACKUP="$BACKUP_CANDIDATE"
    printf '\\n%s\\n' "$INCLUDE_LINE" >> "$MAIN_CONFIG"
  fi
  if ! birdc -s "$SOCKET_PATH" 'configure check'; then
    echo "BIRD configure check 失败" >&2
    return 1
  fi
  RELOAD_REQUIRED=1
  if ! birdc -s "$SOCKET_PATH" configure; then
    echo "BIRD configure 失败" >&2
    return 1
  fi
}

commit_main_config() {
  if [ -n "$MAIN_BACKUP" ]; then
    rm -f "$MAIN_BACKUP" || echo "请清理旧配置备份 $MAIN_BACKUP" >&2
    MAIN_BACKUP=''
  fi
}`;

export const applyBirdInclude = `(
${birdIncludeTransaction}
trap 'restore_main_config' 0
trap 'exit 1' 1 2 15
apply_bird_include
commit_main_config
)`;
