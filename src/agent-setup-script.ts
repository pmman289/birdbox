import type { NodeOnboardingRpkiRequirement } from "../packages/contracts/src/api.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { parsePublicUrl } from "./controller-settings.js";
import { fail } from "./errors.js";
import { includeChecks } from "./bird-include.js";
import { birdIncludeTransaction, setupPreamble, shellSingleQuote } from "./setup-script-common.js";
import { backupAgent, installGuard } from "./agent-setup-script-transaction.js";
import { agentOwnershipGuard } from "./agent-setup-script-identity.js";

export function ensureAgentControllerUrl(value: string, env: NodeJS.ProcessEnv = process.env): void {
  let loopback: boolean;
  try {
    loopback = parsePublicUrl(value).loopback;
  } catch {
    fail(500, "Agent 控制器地址配置无效", "PUBLIC_URL_INVALID");
  }
  if (env.NODE_ENV === "production" && loopback && env.BIRDBOX_ALLOW_LOOPBACK_PUBLIC_URL !== "true") {
    fail(409, "BIRDBOX_PUBLIC_URL 仍是回环地址，远端 Agent 无法回连；请设置节点可达的地址后重建容器", "PUBLIC_URL_LOOPBACK");
  }
}

const detectArchitecture = `detect_agent_arch() {
  machine=$(uname -m)
  if [ "$IS_OPENWRT" -eq 1 ]; then
    . /etc/openwrt_release 2>/dev/null || true
    case "\${DISTRIB_ARCH:-}" in
      mipsel_*) echo mipsle; return;;
      mips_*) echo mips; return;;
      mips64el_*) echo mips64le; return;;
      mips64_*) echo mips64; return;;
      aarch64_*) echo arm64; return;;
      riscv64_*) echo riscv64; return;;
    esac
  fi
  elf_data() {
    if command -v od >/dev/null 2>&1; then
      od -An -tx1 -j5 -N1 /bin/sh | tr -d ' \\n'
    elif command -v hexdump >/dev/null 2>&1; then
      hexdump -s 5 -n 1 -e '1/1 "%02x"' /bin/sh
    fi
  }
  case "$machine" in
    x86_64|amd64) echo amd64;;
    aarch64|arm64) echo arm64;;
    armv7*|armv8l) echo arm;;
    armv6*) echo armv6;;
    armv5*) echo armv5;;
    riscv64) echo riscv64;;
    mipsel) echo mipsle;;
    mips64el) echo mips64le;;
    mips|mips64)
      case "$(elf_data)" in
        01) echo "\${machine}le";;
        02) echo "$machine";;
        *) echo '';;
      esac;;
    *) echo '';;
  esac
}
AGENT_ARCH=$(detect_agent_arch)
[ -n "$AGENT_ARCH" ] || { echo "不支持的 Agent 架构：$(uname -m)" >&2; exit 1; }`;

// BusyBox tr does not consistently support character classes. Strip spacing
// with sed and normalize only hex letters before comparing the two digests.
function verifiedDownload(baseUrl: string): string {
  return `download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 10 --max-time 120 --retry 3 --proto-redir '${baseUrl.startsWith("https://") ? "=https" : "=http,https"}' "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 120 -O "$2" "$1"
  else
    echo '缺少 curl 或 wget' >&2; exit 1
  fi
}
AGENT_URL=${shellSingleQuote(`${baseUrl}/api/agent/releases/latest/download`)}"?arch=$AGENT_ARCH"
CHECKSUM_URL=${shellSingleQuote(`${baseUrl}/api/agent/releases/latest/checksum`)}"?arch=$AGENT_ARCH"
TMP=$(mktemp /usr/local/bin/.birdbox-agent.XXXXXX)
CHECKSUM_TMP=$(mktemp /usr/local/bin/.birdbox-checksum.XXXXXX)
download "$AGENT_URL" "$TMP"
download "$CHECKSUM_URL" "$CHECKSUM_TMP"
test -s "$TMP" || { echo 'Agent 下载文件为空' >&2; exit 1; }
[ "$(wc -c < "$CHECKSUM_TMP")" -le 1024 ] || { echo 'Agent 校验摘要过长' >&2; exit 1; }
EXPECTED=$(sed 's/[[:space:]]//g' < "$CHECKSUM_TMP")
case "$EXPECTED" in ''|*[!0-9a-fA-F]*) echo 'Agent 校验摘要格式错误' >&2; exit 1;; esac
[ "\${#EXPECTED}" -eq 64 ] || { echo 'Agent 校验摘要长度错误' >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL=$(sha256sum "$TMP" | awk '{print $1}')
elif command -v openssl >/dev/null 2>&1; then
  ACTUAL=$(openssl dgst -sha256 "$TMP" | awk '{print $NF}')
else
  echo '缺少 sha256sum 或 openssl，无法验证 Agent 下载' >&2; exit 1
fi
test "$(printf '%s' "$EXPECTED" | tr 'ABCDEF' 'abcdef')" = "$(printf '%s' "$ACTUAL" | tr 'ABCDEF' 'abcdef')" || {
  echo 'Agent 下载校验失败' >&2; exit 1
}
chmod 0755 "$TMP"`;
}

// The first Agent deployment backs up regular files as well as symlinks.
// Reinstallation must not convert an existing file or chmod a shared parent.
const prepareInclude = `BIRD_SOCKET_GID=$(ls -ldn "$SOCKET_PATH" | awk '{print $4}')
case "$BIRD_SOCKET_GID" in ''|*[!0-9]*) echo '无法获取 BIRD Socket 属组' >&2; exit 1;; esac
VERSION_DIR="$CONFIG_DIR/versions"
for DIR in "$CONFIG_DIR" "$VERSION_DIR"; do
  test ! -L "$DIR" || { echo "$DIR 不能是符号链接" >&2; exit 1; }
  if [ ! -d "$DIR" ]; then
    mkdir -p "$DIR"
    chgrp "$BIRD_SOCKET_GID" "$DIR"
    chmod 0750 "$DIR"
  fi
done
if [ -e "$GENERATED_CONFIG" ] || [ -L "$GENERATED_CONFIG" ]; then
  test -f "$GENERATED_CONFIG" || { echo "生成配置不是有效文件：$GENERATED_CONFIG" >&2; exit 1; }
else
  INITIAL_FILE=$(mktemp "$VERSION_DIR/initial.XXXXXX")
  printf '%s\\n' '# Birdbox initial empty include' > "$INITIAL_FILE"
  chgrp "$BIRD_SOCKET_GID" "$INITIAL_FILE"
  chmod 0640 "$INITIAL_FILE"
  ln -s "versions/\${INITIAL_FILE##*/}" "$GENERATED_CONFIG"
fi`;

const serviceFiles = `if [ "$INIT" = systemd ]; then
  SERVICE=/etc/systemd/system/birdbox-agent.service
  SERVICE_TMP=$(mktemp "$SERVICE.XXXXXX")
  cat > "$SERVICE_TMP" <<BIRDBOX_AGENT_UNIT
[Unit]
Description=Birdbox Agent
After=network-online.target
[Service]
EnvironmentFile=$ENV_FILE
ExecStart=/usr/local/bin/birdbox-agent
Restart=always
RestartSec=5
User=root
[Install]
WantedBy=multi-user.target
BIRDBOX_AGENT_UNIT
  chmod 0644 "$SERVICE_TMP"
else
  SERVICE=/etc/init.d/birdbox-agent
  SERVICE_TMP=$(mktemp "$SERVICE.XXXXXX")
  printf '%s\\n' '#!/bin/sh /etc/rc.common' "ENV_FILE='$ENV_FILE'" > "$SERVICE_TMP"
  cat >> "$SERVICE_TMP" <<'BIRDBOX_PROCD'
START=95
USE_PROCD=1
start_service() {
  . "$ENV_FILE"
  procd_open_instance
  procd_set_param command /usr/local/bin/birdbox-agent
  procd_set_param env BIRDBOX_CONTROLLER_URL="$BIRDBOX_CONTROLLER_URL" BIRDBOX_NODE_ID="$BIRDBOX_NODE_ID" \\
    BIRDBOX_AGENT_TOKEN="$BIRDBOX_AGENT_TOKEN" BIRDBOX_AGENT_REQUIRE_HTTPS="$BIRDBOX_AGENT_REQUIRE_HTTPS" \\
    BIRDBOX_CONTROLLER_CA_FILE="\${BIRDBOX_CONTROLLER_CA_FILE:-}" \\
    BIRDBOX_ALLOWED_MAIN_CONFIG="$BIRDBOX_ALLOWED_MAIN_CONFIG" BIRDBOX_ALLOWED_GENERATED_CONFIG="$BIRDBOX_ALLOWED_GENERATED_CONFIG" \\
    BIRDBOX_BIRD_SERVICE="\${BIRDBOX_BIRD_SERVICE:-}" \\
    BIRDBOX_ALLOWED_SOCKET="$BIRDBOX_ALLOWED_SOCKET" BIRDBOX_AGENT_LEGACY_EXEC="$BIRDBOX_AGENT_LEGACY_EXEC"
  procd_set_param respawn
  procd_close_instance
}
BIRDBOX_PROCD
  chmod 0755 "$SERVICE_TMP"
fi`;

const startService = `REPLACING=1
mv -f "$TMP" /usr/local/bin/birdbox-agent
mv -f "$ENV_TMP" "$ENV_FILE"
mv -f "$SERVICE_TMP" "$SERVICE"
CONTROLLING=1
if [ "$INIT" = systemd ]; then
  systemctl daemon-reload
  systemctl enable birdbox-agent
  systemctl restart birdbox-agent
  systemctl is-active --quiet birdbox-agent || {
    echo 'Birdbox Agent 启动失败，请执行 systemctl status birdbox-agent 和 journalctl -u birdbox-agent 查看原因' >&2; exit 1
  }
else
  /etc/init.d/birdbox-agent enable
  if /etc/init.d/birdbox-agent running >/dev/null 2>&1; then /etc/init.d/birdbox-agent restart; else /etc/init.d/birdbox-agent start; fi
  ATTEMPT=0
  while ! /etc/init.d/birdbox-agent running >/dev/null 2>&1; do
    [ "$ATTEMPT" -lt 10 ] || {
      echo 'Birdbox Agent 启动失败，请执行 /etc/init.d/birdbox-agent status 和 logread 查看原因' >&2; exit 1
    }
    ATTEMPT=$((ATTEMPT + 1))
    sleep 1
  done
fi
COMMITTED=1
echo 'Birdbox Agent 已启动，等待主控注册'`;

export function agentSetupScript(
  node: ManagedNode, controllerUrl: string, token: string, requirements: readonly NodeOnboardingRpkiRequirement[],
) {
  return prepareAgentSetup(node, controllerUrl, requirements)(token);
}

export function prepareAgentSetup(
  node: ManagedNode, controllerUrl: string, requirements: readonly NodeOnboardingRpkiRequirement[],
  existingInclude = false,
) {
  if (node.deploymentMode !== "include") fail(400, "Agent 安装只支持 Include 模式", "AGENT_INCLUDE_REQUIRED");
  const { includeLine, script } = setupPreamble(node, requirements);
  const ownership = agentOwnershipGuard(node.id);
  const migration = existingInclude ? [
    'test -f "$GENERATED_CONFIG" && test ! -L "$GENERATED_CONFIG" || { echo "请先按节点运维文档拆分旧主配置，准备普通文件 $GENERATED_CONFIG" >&2; exit 1; }',
    ...includeChecks(node),
  ].join("\n") : "";
  const baseUrl = controllerUrl.replace(/\/+$/, "");
  return (token: string) => ({
    includeLine,
    script: `${script}
${migration}
for REQUIRED_COMMAND in birdc awk sed tr mktemp chmod cp mv ln ls chgrp mkdir rmdir rm wc; do
  command -v "$REQUIRED_COMMAND" >/dev/null 2>&1 || { echo "缺少 $REQUIRED_COMMAND 命令" >&2; exit 1; }
done
if [ "$IS_OPENWRT" -eq 1 ] && [ -r /etc/rc.common ]; then
  INIT=procd
elif command -v systemctl >/dev/null 2>&1; then
  INIT=systemd
else
  echo '未找到 systemd 或 OpenWrt procd 服务管理器' >&2; exit 1
fi
${detectArchitecture}
${installGuard}
${ownership}
mkdir -p /usr/local/bin
${verifiedDownload(baseUrl)}

require_agent_owner
${prepareInclude}

# An existing SSH installation may own /etc/birdbox. Keep root service
# credentials outside any directory that another user can replace files in.
safe_env_dir() {
  test ! -L /etc/birdbox || return 1
  if [ ! -e /etc/birdbox ]; then mkdir /etc/birdbox || return 1; fi
  test -d /etc/birdbox || return 1
  trusted_agent_path /etc/birdbox
}
if safe_env_dir; then
  ENV_FILE=/etc/birdbox/agent.env
else
  ENV_FILE=/etc/birdbox-agent.env
  echo "保留原目录权限，Agent 环境文件使用 $ENV_FILE" >&2
fi
test ! -d "$ENV_FILE" || { echo "$ENV_FILE 不能是目录" >&2; exit 1; }
ENV_TMP=$(mktemp "$ENV_FILE.XXXXXX")
cat > "$ENV_TMP" <<'BIRDBOX_AGENT_ENV'
BIRDBOX_CONTROLLER_URL=${shellSingleQuote(controllerUrl)}
BIRDBOX_NODE_ID=${shellSingleQuote(node.id)}
BIRDBOX_AGENT_TOKEN=${shellSingleQuote(token)}
BIRDBOX_AGENT_REQUIRE_HTTPS=${controllerUrl.toLowerCase().startsWith("https://") ? "true" : "false"}
BIRDBOX_ALLOWED_MAIN_CONFIG=${shellSingleQuote(node.mainConfigPath)}
BIRDBOX_ALLOWED_GENERATED_CONFIG=${shellSingleQuote(node.generatedConfigPath)}
BIRDBOX_ALLOWED_SOCKET=${shellSingleQuote(node.socketPath)}
BIRDBOX_AGENT_LEGACY_EXEC=disabled
BIRDBOX_AGENT_ENV
chmod 0600 "$ENV_TMP"
${serviceFiles}

${backupAgent}
${birdIncludeTransaction}
require_agent_owner
apply_bird_include${existingInclude ? " existing" : ""}

require_agent_owner
${startService}
`,
  });
}
