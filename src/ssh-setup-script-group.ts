// An OpenWrt socket in group 0 must be moved to a dedicated group.
// The caller owns the backup until the entire installation succeeds.
export const prepareBirdGroup = `if [ "$BIRD_SOCKET_GROUP_ID" = 0 ]; then
  BIRD_GROUP="$PRIMARY_GROUP"
  BIRD_GROUP_ID="$PRIMARY_GROUP_ID"
  BIRD_INIT=/etc/init.d/bird
  test ! -L "$BIRD_INIT" && test -f "$BIRD_INIT" || { echo "无法适配 OpenWrt BIRD 控制组：缺少 $BIRD_INIT" >&2; exit 1; }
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
    echo "无法识别 $BIRD_INIT 的 procd 启动命令，未修改 BIRD 服务" >&2
    exit 1
  fi
  chown root:root "$INIT_PATCH"
  chmod 0755 "$INIT_PATCH"
  INIT_MODIFIED=1
  mv -f "$INIT_PATCH" "$BIRD_INIT"
  if ! "$BIRD_INIT" restart; then
    echo "OpenWrt BIRD 服务重启失败" >&2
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
    echo "OpenWrt BIRD 控制 Socket 未切换到 $BIRD_GROUP 用户组" >&2
    exit 1
  fi
else
  BIRD_GROUP="$BIRD_SOCKET_GROUP"
  BIRD_GROUP_ID="$BIRD_SOCKET_GROUP_ID"
fi`;

// Grant socket access only once the proposed include has passed BIRD checks.
export const grantBirdAccess = `if ! id -G "$BIRDBOX_USER" | tr ' ' '\\n' | grep -Fx -- "$BIRD_GROUP_ID" >/dev/null 2>&1; then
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
id -G "$BIRDBOX_USER" | tr ' ' '\\n' | grep -Fx -- "$BIRD_GROUP_ID" >/dev/null 2>&1 || {
  echo "$BIRDBOX_USER 未成功加入 $BIRD_GROUP 用户组" >&2
  exit 1
}`;
