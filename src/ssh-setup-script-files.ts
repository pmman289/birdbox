export const prepareSshInclude = `if [ -L "$CONFIG_DIR" ]; then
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
  test ! -L "$CONFIG_DIR/$CURRENT_TARGET" && test -f "$CONFIG_DIR/$CURRENT_TARGET" || {
    echo "$GENERATED_CONFIG 的目标必须是有效的普通文件" >&2; exit 1
  }
elif [ -e "$GENERATED_CONFIG" ]; then
  echo "$GENERATED_CONFIG 已存在且不是符号链接，拒绝覆盖" >&2
  exit 1
else
  INITIAL_FILE=$(mktemp "$CONFIG_DIR/versions/initial.XXXXXX")
  printf '%s\\n' '# Birdbox initial empty include' > "$INITIAL_FILE"
  chown "$BIRDBOX_USER:$BIRD_GROUP" "$INITIAL_FILE"
  chmod 0640 "$INITIAL_FILE"
  ln -s "versions/\${INITIAL_FILE##*/}" "$GENERATED_CONFIG"
  chown -h "$BIRDBOX_USER:$BIRD_GROUP" "$GENERATED_CONFIG" 2>/dev/null || true
fi`;

export const stageSshKey = `test ! -L "$HOME_DIR" || { echo "$BIRDBOX_USER 的 Home 目录不能是符号链接" >&2; exit 1; }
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
fi
KEY_TEMP=$(mktemp "$HOME_DIR/.ssh/authorized_keys.birdbox.XXXXXX")
if [ -f "$HOME_DIR/.ssh/authorized_keys" ]; then
  CONTROLLER_KEY_ID=$(printf '%s\\n' "$CONTROLLER_KEY" | awk '{ print $1 " " $2 }')
  # Remove every old entry for this key, including less restrictive duplicates.
  # Do not remove unrelated entries whose comments mention the controller.
  awk -v key_id="$CONTROLLER_KEY_ID" '
    /^[[:space:]]*#/ { print; next }
    {
      for (i = 1; i < NF; ++i) {
        if ($i ~ /^(ssh-|ecdsa-|sk-|rsa-sha2-)/) {
          if (($i " " $(i+1)) == key_id) next
          break
        }
      }
      print
    }
  ' "$HOME_DIR/.ssh/authorized_keys" > "$KEY_TEMP"
fi
printf '%s\\n' "$KEY_LINE" >> "$KEY_TEMP"
grep -Fx -- "$KEY_LINE" "$KEY_TEMP" >/dev/null 2>&1 || { echo "SSH 公钥预写失败" >&2; exit 1; }
chown "$BIRDBOX_USER:$PRIMARY_GROUP" "$KEY_TEMP"
chmod 0600 "$KEY_TEMP"`;
