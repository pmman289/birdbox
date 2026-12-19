import type { NodeOnboardingRpkiRequirement } from "../packages/contracts/src/api.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { applyBirdInclude, setupPreamble, shellSingleQuote } from "./setup-script-common.js";

export function sshSetupScript(
  node: ManagedNode & { sshUser: string },
  controllerPublicKey: string,
  rpkiRequirements: readonly NodeOnboardingRpkiRequirement[],
) {
  const { includeLine, script } = setupPreamble(node, rpkiRequirements);
  return {
    includeLine,
    script: `${script}
BIRDBOX_USER=${shellSingleQuote(node.sshUser)}
CONTROLLER_KEY=${shellSingleQuote(controllerPublicKey)}
KEY_LINE="restrict $CONTROLLER_KEY"
MANAGED_SHELL=/bin/sh
if [ "$IS_OPENWRT" -eq 1 ]; then MANAGED_SHELL=/bin/ash; fi
for REQUIRED_COMMAND in birdc mkdir mktemp awk grep chown chgrp chmod cp mv ln readlink id cut tr ls; do
  command -v "$REQUIRED_COMMAND" >/dev/null 2>&1 || { echo "缺少 $REQUIRED_COMMAND 命令" >&2; exit 1; }
done

file_uid() {
  if command -v stat >/dev/null 2>&1; then
    stat -c '%u' "$1"
  else
    LC_ALL=C ls -ldn "$1" | awk 'NR == 1 { print $3; exit }'
  fi
}

file_gid() {
  if command -v stat >/dev/null 2>&1; then
    stat -c '%g' "$1"
  else
    LC_ALL=C ls -ldn "$1" | awk 'NR == 1 { print $4; exit }'
  fi
}

group_name_for_id() {
  awk -F: -v group_id="$1" '$3 == group_id { print $1; exit }' /etc/group
}

file_group_name() {
  if command -v stat >/dev/null 2>&1; then
    stat -c '%G' "$1"
  else
    group_name_for_id "$(file_gid "$1")"
  fi
}

file_owned_by() {
  [ "$(file_uid "$1")" = "$2" ] && [ "$(file_gid "$1")" = "$3" ]
}

BIRD_SOCKET_GROUP_ID=$(file_gid "$SOCKET_PATH")
BIRD_SOCKET_GROUP=$(file_group_name "$SOCKET_PATH")
case "$BIRD_SOCKET_GROUP" in
  ''|UNKNOWN) echo "无法根据 GID $BIRD_SOCKET_GROUP_ID 识别 BIRD Socket 用户组" >&2; exit 1 ;;
esac
if { [ "$BIRD_SOCKET_GROUP" = root ] || [ "$BIRD_SOCKET_GROUP_ID" = 0 ]; } && [ "$IS_OPENWRT" -ne 1 ]; then
  echo "BIRD Socket 不能使用 root 用户组，请先为 BIRD 配置专用控制组" >&2
  exit 1
fi

if ! id "$BIRDBOX_USER" >/dev/null 2>&1; then
  if [ "$IS_OPENWRT" -eq 1 ]; then
    USER_HOME_ROOT=/etc/birdbox-users
  else
    USER_HOME_ROOT=/var/lib/birdbox-users
  fi
  USER_HOME="$USER_HOME_ROOT/$BIRDBOX_USER"
  test ! -L "$USER_HOME_ROOT" || { echo "$USER_HOME_ROOT 不能是符号链接" >&2; exit 1; }
  mkdir -p "$USER_HOME_ROOT"
  chown root:root "$USER_HOME_ROOT"
  chmod 0755 "$USER_HOME_ROOT"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --create-home --user-group --home-dir "$USER_HOME" --shell "$MANAGED_SHELL" "$BIRDBOX_USER"
  elif command -v adduser >/dev/null 2>&1; then
    if adduser --system --disabled-password --gecos '' --home "$USER_HOME" --shell "$MANAGED_SHELL" --group "$BIRDBOX_USER"; then
      :
    else
      adduser -D -h "$USER_HOME" -s "$MANAGED_SHELL" "$BIRDBOX_USER"
    fi
  else
    echo "无法创建用户：缺少 useradd/adduser" >&2
    exit 1
  fi
fi
id "$BIRDBOX_USER" >/dev/null 2>&1 || { echo "创建用户 $BIRDBOX_USER 失败" >&2; exit 1; }
[ "$(id -u "$BIRDBOX_USER")" -ne 0 ] || { echo "Birdbox SSH 用户不能是 root" >&2; exit 1; }
BIRDBOX_USER_ID=$(id -u "$BIRDBOX_USER")

if command -v getent >/dev/null 2>&1; then
  PASSWD_ENTRY=$(getent passwd "$BIRDBOX_USER")
else
  PASSWD_ENTRY=$(awk -F: -v user="$BIRDBOX_USER" '$1 == user { print; exit }' /etc/passwd)
fi
HOME_DIR=$(printf '%s\n' "$PASSWD_ENTRY" | cut -d: -f6)
USER_SHELL=$(printf '%s\n' "$PASSWD_ENTRY" | cut -d: -f7)
PRIMARY_GROUP=$(id -gn "$BIRDBOX_USER")
PRIMARY_GROUP_ID=$(id -g "$BIRDBOX_USER")
if [ "$IS_OPENWRT" -eq 1 ]; then
  case "$HOME_DIR" in
    /var/*|/tmp/*)
      PERSISTENT_HOME_ROOT=/etc/birdbox-users
      PERSISTENT_HOME="$PERSISTENT_HOME_ROOT/$BIRDBOX_USER"
      test ! -L "$HOME_DIR" || { echo "$BIRDBOX_USER 的 Home 目录不能是符号链接" >&2; exit 1; }
      command -v usermod >/dev/null 2>&1 || { echo "无法把 $BIRDBOX_USER 的 Home 迁移到持久存储：缺少 usermod" >&2; exit 1; }
      mkdir -p "$PERSISTENT_HOME_ROOT"
      chown root:root "$PERSISTENT_HOME_ROOT"
      chmod 0755 "$PERSISTENT_HOME_ROOT"
      usermod -d "$PERSISTENT_HOME" -m "$BIRDBOX_USER"
      HOME_DIR="$PERSISTENT_HOME"
      ;;
  esac
fi
case "$HOME_DIR" in
  /?*) ;;
  *) echo "$BIRDBOX_USER 的 Home 目录不合法" >&2; exit 1 ;;
esac
case "$USER_SHELL" in
  */nologin|*/false)
    if command -v usermod >/dev/null 2>&1; then
      usermod -s "$MANAGED_SHELL" "$BIRDBOX_USER"
    elif command -v chsh >/dev/null 2>&1; then
      chsh -s "$MANAGED_SHELL" "$BIRDBOX_USER"
    else
      echo "无法为 $BIRDBOX_USER 设置可执行 SSH 命令的 Shell" >&2
      exit 1
    fi
    USER_SHELL="$MANAGED_SHELL"
    ;;
esac
if [ "$IS_OPENWRT" -eq 1 ] && { [ ! -r /etc/shells ] || ! grep -Fx -- "$USER_SHELL" /etc/shells >/dev/null 2>&1; }; then
  if command -v usermod >/dev/null 2>&1; then
    usermod -s "$MANAGED_SHELL" "$BIRDBOX_USER"
  elif command -v chsh >/dev/null 2>&1; then
    chsh -s "$MANAGED_SHELL" "$BIRDBOX_USER"
  else
    echo "无法为 Dropbear 设置有效登录 Shell：缺少 usermod/chsh" >&2
    exit 1
  fi
  USER_SHELL="$MANAGED_SHELL"
fi
case "$USER_SHELL" in
  /?*) ;;
  *) echo "$BIRDBOX_USER 的登录 Shell 路径不合法：$USER_SHELL" >&2; exit 1 ;;
esac
test -x "$USER_SHELL" || { echo "$BIRDBOX_USER 的登录 Shell 不可执行：$USER_SHELL" >&2; exit 1; }
if [ "$IS_OPENWRT" -eq 1 ]; then
  test -r /etc/shells && grep -Fx -- "$USER_SHELL" /etc/shells >/dev/null 2>&1 || {
    echo "Dropbear 不接受登录 Shell $USER_SHELL：该路径未登记在 /etc/shells" >&2
    exit 1
  }
fi
if command -v runuser >/dev/null 2>&1; then
  runuser -u "$BIRDBOX_USER" -- "$USER_SHELL" -c ':' >/dev/null 2>&1 || {
    echo "$BIRDBOX_USER 无法执行登录 Shell $USER_SHELL；请检查 Shell 文件及其父目录权限（例如 /usr/bin 通常应为 0755）" >&2
    exit 1
  }
elif command -v su >/dev/null 2>&1; then
  su -s "$USER_SHELL" "$BIRDBOX_USER" -c ':' >/dev/null 2>&1 || {
    echo "$BIRDBOX_USER 无法执行登录 Shell $USER_SHELL；请检查 Shell 文件及其父目录权限（例如 /usr/bin 通常应为 0755）" >&2
    exit 1
  }
elif command -v setpriv >/dev/null 2>&1; then
  setpriv --reuid="$BIRDBOX_USER_ID" --regid="$PRIMARY_GROUP_ID" --init-groups "$USER_SHELL" -c ':' >/dev/null 2>&1 || {
    echo "$BIRDBOX_USER 无法执行登录 Shell $USER_SHELL；请检查 Shell 文件及其父目录权限（例如 /usr/bin 通常应为 0755）" >&2
    exit 1
  }
elif [ "$IS_OPENWRT" -eq 1 ]; then
  # 精简版 OpenWrt 常不包含 su/runuser；Dropbear 会直接按 passwd 中的
  # Shell 启动会话，因此前面的路径、权限和 /etc/shells 校验已足够。
  echo "OpenWrt 未提供 runuser/su，已跳过切换用户 Shell 验证；Dropbear 将使用 $USER_SHELL 启动 $BIRDBOX_USER 会话" >&2
else
  echo "无法验证 $BIRDBOX_USER 的登录 Shell：缺少 runuser/su" >&2
  exit 1
fi

if [ "$BIRD_SOCKET_GROUP_ID" = 0 ]; then
  BIRD_GROUP="$PRIMARY_GROUP"
  BIRD_GROUP_ID="$PRIMARY_GROUP_ID"
  BIRD_INIT=/etc/init.d/bird
  test -f "$BIRD_INIT" || { echo "无法适配 OpenWrt BIRD 控制组：缺少 $BIRD_INIT" >&2; exit 1; }
  if grep -Eq '^[[:space:]]*procd_set_param[[:space:]]+command.*[[:space:]]-g[[:space:]]' "$BIRD_INIT"; then
    echo "$BIRD_INIT 已配置 BIRD 运行组，但当前 Socket 仍属于 root；请先修复现有 procd 配置" >&2
    exit 1
  fi
  INIT_BACKUP=$(mktemp "$BIRD_INIT.birdbox-backup.XXXXXX")
  INIT_PATCH=$(mktemp "$BIRD_INIT.birdbox-patch.XXXXXX")
  cp -p "$BIRD_INIT" "$INIT_BACKUP"
  if ! awk -v group="$BIRD_GROUP" '
    BEGIN { changed = 0 }
    /^[[:space:]]*procd_set_param[[:space:]]+command[[:space:]]/ && index($0, "$BIRD_BIN") {
      print $0 " -g " group
      changed += 1
      next
    }
    { print }
    END { if (changed != 1) exit 42 }
  ' "$BIRD_INIT" > "$INIT_PATCH"; then
    rm -f "$INIT_BACKUP" "$INIT_PATCH"
    echo "无法识别 $BIRD_INIT 的 procd 启动命令，未修改 BIRD 服务" >&2
    exit 1
  fi
  chown root:root "$INIT_PATCH"
  chmod 0755 "$INIT_PATCH"
  mv -f "$INIT_PATCH" "$BIRD_INIT"
  if ! "$BIRD_INIT" restart; then
    cp -p "$INIT_BACKUP" "$BIRD_INIT"
    "$BIRD_INIT" restart >/dev/null 2>&1 || true
    rm -f "$INIT_BACKUP"
    echo "OpenWrt BIRD 服务重启失败，init 脚本已恢复" >&2
    exit 1
  fi
  SOCKET_READY=0
  ATTEMPT=0
  while [ "$ATTEMPT" -lt 10 ]; do
    if [ -S "$SOCKET_PATH" ] \
      && [ "$(file_gid "$SOCKET_PATH")" = "$BIRD_GROUP_ID" ] \
      && birdc -s "$SOCKET_PATH" 'show status' >/dev/null 2>&1; then
      SOCKET_READY=1
      break
    fi
    ATTEMPT=$((ATTEMPT + 1))
    sleep 1
  done
  if [ "$SOCKET_READY" -ne 1 ]; then
    cp -p "$INIT_BACKUP" "$BIRD_INIT"
    "$BIRD_INIT" restart >/dev/null 2>&1 || true
    rm -f "$INIT_BACKUP"
    echo "OpenWrt BIRD 控制 Socket 未切换到 $BIRD_GROUP 用户组，init 脚本已恢复" >&2
    exit 1
  fi
  rm -f "$INIT_BACKUP"
else
  BIRD_GROUP="$BIRD_SOCKET_GROUP"
  BIRD_GROUP_ID="$BIRD_SOCKET_GROUP_ID"
fi

if ! id -G "$BIRDBOX_USER" | tr ' ' '\n' | grep -Fx -- "$BIRD_GROUP_ID" >/dev/null 2>&1; then
  if command -v usermod >/dev/null 2>&1; then
    usermod -a -G "$BIRD_GROUP" "$BIRDBOX_USER"
  elif command -v addgroup >/dev/null 2>&1; then
    addgroup "$BIRDBOX_USER" "$BIRD_GROUP"
  elif command -v gpasswd >/dev/null 2>&1; then
    gpasswd -a "$BIRDBOX_USER" "$BIRD_GROUP"
  else
    echo "无法把 $BIRDBOX_USER 加入 $BIRD_GROUP 用户组" >&2
    exit 1
  fi
fi
id -G "$BIRDBOX_USER" | tr ' ' '\n' | grep -Fx -- "$BIRD_GROUP_ID" >/dev/null 2>&1 || {
  echo "$BIRDBOX_USER 未成功加入 $BIRD_GROUP 用户组" >&2
  exit 1
}

if [ -L "$CONFIG_DIR" ]; then
  echo "$CONFIG_DIR 不能是符号链接" >&2
  exit 1
fi
if [ -e "$CONFIG_DIR" ]; then
  test -d "$CONFIG_DIR" || { echo "$CONFIG_DIR 不是目录" >&2; exit 1; }
  file_owned_by "$CONFIG_DIR" "$BIRDBOX_USER_ID" "$BIRD_GROUP_ID" || {
    echo "$CONFIG_DIR 已存在但不属于 $BIRDBOX_USER:$BIRD_GROUP，拒绝接管" >&2
    exit 1
  }
else
  mkdir -p "$CONFIG_DIR"
  chown "$BIRDBOX_USER:$BIRD_GROUP" "$CONFIG_DIR"
fi
if [ -L "$CONFIG_DIR/versions" ]; then
  echo "$CONFIG_DIR/versions 不能是符号链接" >&2
  exit 1
fi
if [ -e "$CONFIG_DIR/versions" ]; then
  test -d "$CONFIG_DIR/versions" || { echo "$CONFIG_DIR/versions 不是目录" >&2; exit 1; }
  file_owned_by "$CONFIG_DIR/versions" "$BIRDBOX_USER_ID" "$BIRD_GROUP_ID" || {
    echo "$CONFIG_DIR/versions 已存在但不属于 $BIRDBOX_USER:$BIRD_GROUP，拒绝接管" >&2
    exit 1
  }
else
  mkdir -p "$CONFIG_DIR/versions"
  chown "$BIRDBOX_USER:$BIRD_GROUP" "$CONFIG_DIR/versions"
fi
chmod 0750 "$CONFIG_DIR" "$CONFIG_DIR/versions"
if [ -L "$GENERATED_CONFIG" ]; then
  CURRENT_TARGET=$(readlink "$GENERATED_CONFIG")
  TARGET_FILE=\${CURRENT_TARGET#versions/}
  case "$CURRENT_TARGET:$TARGET_FILE" in
    versions/*:|versions/*:.|versions/*:..|versions/*:*/*) echo "$GENERATED_CONFIG 的现有目标不安全" >&2; exit 1 ;;
    versions/*:*) ;;
    *) echo "$GENERATED_CONFIG 必须指向 versions 目录中的文件" >&2; exit 1 ;;
  esac
elif [ -e "$GENERATED_CONFIG" ]; then
  echo "$GENERATED_CONFIG 已存在且不是符号链接，拒绝覆盖" >&2
  exit 1
else
  printf '%s\n' '# Birdbox initial empty include' > "$CONFIG_DIR/versions/initial.conf"
  chown "$BIRDBOX_USER:$BIRD_GROUP" "$CONFIG_DIR/versions/initial.conf"
  chmod 0640 "$CONFIG_DIR/versions/initial.conf"
  ln -s 'versions/initial.conf' "$GENERATED_CONFIG"
  chown -h "$BIRDBOX_USER:$BIRD_GROUP" "$GENERATED_CONFIG" 2>/dev/null || true
fi
test ! -L "$HOME_DIR" || { echo "$BIRDBOX_USER 的 Home 目录不能是符号链接" >&2; exit 1; }
if [ -e "$HOME_DIR" ]; then
  test -d "$HOME_DIR" || { echo "$BIRDBOX_USER 的 Home 路径不是目录" >&2; exit 1; }
  [ "$(file_uid "$HOME_DIR")" = "$BIRDBOX_USER_ID" ] || { echo "$BIRDBOX_USER 的 Home 目录属主不正确" >&2; exit 1; }
else
  mkdir -p "$HOME_DIR"
  chown "$BIRDBOX_USER:$PRIMARY_GROUP" "$HOME_DIR"
fi
chmod 0750 "$HOME_DIR"
if [ -L "$HOME_DIR/.ssh" ]; then
  echo "$HOME_DIR/.ssh 不能是符号链接" >&2
  exit 1
elif [ -e "$HOME_DIR/.ssh" ]; then
  test -d "$HOME_DIR/.ssh" || { echo "$HOME_DIR/.ssh 不是目录" >&2; exit 1; }
  file_owned_by "$HOME_DIR/.ssh" "$BIRDBOX_USER_ID" "$PRIMARY_GROUP_ID" || { echo "$HOME_DIR/.ssh 属主不正确" >&2; exit 1; }
else
  mkdir -p "$HOME_DIR/.ssh"
  chown "$BIRDBOX_USER:$PRIMARY_GROUP" "$HOME_DIR/.ssh"
fi
chmod 0700 "$HOME_DIR/.ssh"
if [ -L "$HOME_DIR/.ssh/authorized_keys" ]; then
  echo "$HOME_DIR/.ssh/authorized_keys 不能是符号链接" >&2
  exit 1
elif [ -e "$HOME_DIR/.ssh/authorized_keys" ]; then
  test -f "$HOME_DIR/.ssh/authorized_keys" || { echo "$HOME_DIR/.ssh/authorized_keys 不是普通文件" >&2; exit 1; }
  file_owned_by "$HOME_DIR/.ssh/authorized_keys" "$BIRDBOX_USER_ID" "$PRIMARY_GROUP_ID" || { echo "$HOME_DIR/.ssh/authorized_keys 属主不正确" >&2; exit 1; }
else
  : > "$HOME_DIR/.ssh/authorized_keys"
  chown "$BIRDBOX_USER:$PRIMARY_GROUP" "$HOME_DIR/.ssh/authorized_keys"
fi
chmod 0600 "$HOME_DIR/.ssh/authorized_keys"
if ! grep -Fx -- "$KEY_LINE" "$HOME_DIR/.ssh/authorized_keys" >/dev/null 2>&1; then
  CONTROLLER_KEY_ID=$(printf '%s\n' "$CONTROLLER_KEY" | awk '{ print $1 " " $2 }')
  KEY_TEMP=$(mktemp "$HOME_DIR/.ssh/authorized_keys.birdbox.XXXXXX")
  trap 'rm -f "$KEY_TEMP"' 0
  trap 'rm -f "$KEY_TEMP"; exit 1' 1 2 15
  GREP_STATUS=0
  grep -Fv -- "$CONTROLLER_KEY_ID" "$HOME_DIR/.ssh/authorized_keys" > "$KEY_TEMP" || GREP_STATUS=$?
  [ "$GREP_STATUS" -le 1 ] || { rm -f "$KEY_TEMP"; echo "无法读取现有 authorized_keys" >&2; exit "$GREP_STATUS"; }
  printf '%s\n' "$KEY_LINE" >> "$KEY_TEMP"
  chown "$BIRDBOX_USER:$PRIMARY_GROUP" "$KEY_TEMP"
  chmod 0600 "$KEY_TEMP"
  mv -f "$KEY_TEMP" "$HOME_DIR/.ssh/authorized_keys"
  trap - 0 1 2 15
fi

${applyBirdInclude}
echo "Birdbox 节点准备完成：用户、SSH 公钥、Include 和 BIRD 配置均已就绪"
`,
  };
}
