// The account must be able to log in independently of the BIRD service.
// OpenWrt needs a persistent home and a shell accepted by Dropbear.
export const prepareSshAccount = `file_uid() {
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
HOME_DIR=$(printf '%s\\n' "$PASSWD_ENTRY" | cut -d: -f6)
USER_SHELL=$(printf '%s\\n' "$PASSWD_ENTRY" | cut -d: -f7)
PRIMARY_GROUP=$(id -gn "$BIRDBOX_USER")
PRIMARY_GROUP_ID=$(id -g "$BIRDBOX_USER")
[ "$PRIMARY_GROUP_ID" != 0 ] || { echo "SSH 用户不能以 root 组作为主组" >&2; exit 1; }
case "$PRIMARY_GROUP" in
  ''|root|-*|*[!A-Za-z0-9_.-]*) echo "SSH 用户的主组名称不合法" >&2; exit 1 ;;
esac
if [ "$IS_OPENWRT" -eq 1 ]; then
  case "$HOME_DIR" in
    /var/*|/tmp/*)
      PERSISTENT_HOME_ROOT=/etc/birdbox-users
      PERSISTENT_HOME="$PERSISTENT_HOME_ROOT/$BIRDBOX_USER"
      test ! -L "$HOME_DIR" || { echo "$BIRDBOX_USER 的 Home 目录不能是符号链接" >&2; exit 1; }
      command -v usermod >/dev/null 2>&1 || { echo "无法把 $BIRDBOX_USER 的 Home 迁移到持久存储：缺少 usermod" >&2; exit 1; }
      test ! -L "$PERSISTENT_HOME_ROOT" || { echo "$PERSISTENT_HOME_ROOT 不能是符号链接" >&2; exit 1; }
      mkdir -p "$PERSISTENT_HOME_ROOT"
      chown root:root "$PERSISTENT_HOME_ROOT"
      chmod 0755 "$PERSISTENT_HOME_ROOT"
      usermod -d "$PERSISTENT_HOME" -m "$BIRDBOX_USER"
      HOME_DIR="$PERSISTENT_HOME"
      ;;
  esac
fi
case "$HOME_DIR/" in
  /root/|*/../*|*/./*) echo "$BIRDBOX_USER 的 Home 目录不合法" >&2; exit 1 ;;
  /?*/) ;;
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
fi`;
