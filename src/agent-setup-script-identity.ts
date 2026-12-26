import { normalizeId } from "./bird-normalize-common.js";
import { shellSingleQuote } from "./setup-script-common.js";

/** A single, literal assignment. The identifier alphabet contains no ERE
 * operators. Keep historical bare IDs and both quote styles readable. */
export function agentIdAssignment(nodeId: string): string {
  const id = normalizeId(nodeId, "Agent 节点 ID");
  return `^[ \\t]*(export[ \\t]+)?BIRDBOX_NODE_ID[ \\t]*=[ \\t]*(${id}|'${id}'|"${id}")[ \\t]*\\r?$`;
}

/** The binary and service are host-wide, even on machines with a separate
 * main config per BIRD instance. Never source or log an existing env file. */
export function agentOwnershipGuard(nodeId: string): string {
  return `trusted_agent_path() {
  LC_ALL=C ls -ldn "$1" | awk '
    NR == 1 { ok = ($3 == 0 && substr($1,6,1) != "w" && substr($1,9,1) != "w") }
    END { exit !ok }'
}

owns_agent_env() {
  LC_ALL=C awk -v wanted=${shellSingleQuote(agentIdAssignment(nodeId))} '
    BEGIN { single = sprintf("%c", 39); double = sprintf("%c", 34) }
    /^[[:space:]]*([#;]|$)/ { next }
    $0 ~ wanted { seen++; next }
    {
      # Other entries must be single-line assignments. Ambiguous, duplicate
      # or conflicting identities are not evidence of ownership.
      if (index($0, "BIRDBOX_NODE_ID") || $0 !~ /^[ \t]*(export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=/) {
        bad = 1; exit
      }
      sub(/^[^=]*=[ \t]*/, "")
      sub(/[[:space:]]+$/, "")
      first = substr($0, 1, 1)
      if (first == single || first == double) {
        if (length($0) < 2 || substr($0, length($0)) != first) { bad = 1; exit }
      } else if ($0 ~ /[[:space:]]/ || index($0, sprintf("%c", 92))) { bad = 1; exit }
    }
    END { if (bad || seen != 1) exit 1 }
  ' 2>/dev/null < "$1"
}

check_agent_owner() {
  test ! -L /etc/birdbox || return 1
  if [ -e /etc/birdbox ]; then
    test -d /etc/birdbox && test -x /etc/birdbox || return 1
  fi
  owner_found=0
  for current_env in /etc/birdbox/agent.env /etc/birdbox-agent.env; do
    test ! -L "$current_env" || return 1
    if [ ! -e "$current_env" ]; then continue; fi
    if [ "$current_env" = /etc/birdbox/agent.env ]; then trusted_agent_path /etc/birdbox || return 1; fi
    test -f "$current_env" && test -r "$current_env" || return 1
    trusted_agent_path "$current_env" && owns_agent_env "$current_env" || return 1
    owner_found=1
  done
  for installed in /etc/systemd/system/birdbox-agent.service /etc/init.d/birdbox-agent /usr/local/bin/birdbox-agent; do
    test ! -L "$installed" || return 1
    if [ -e "$installed" ]; then
      test -f "$installed" && test "$owner_found" -eq 1 || return 1
      trusted_agent_path "$installed" || return 1
    fi
  done
}

require_agent_owner() {
  if ! check_agent_owner; then
    echo '本机已有其他节点的 Agent 或无法确认归属。请核对两处环境文件及服务，先完成原节点退役。同一台主机只能安装一个 Birdbox Agent' >&2
    exit 1
  fi
}

mkdir "$AGENT_INSTALL_LOCK" || {
  echo "无法取得本机 Agent 安装锁，请核对是否有安装正在运行：$AGENT_INSTALL_LOCK" >&2
  exit 1
}
AGENT_LOCK_HELD=1
require_agent_owner`;
}
