// Backups stay on their target filesystems. A missing backup means there
// was no previous file, not that the existing file could not be copied.
export const installGuard = `TMP=''
CHECKSUM_TMP=''
ENV_TMP=''
SERVICE_TMP=''
OLD_PROGRAM=''
OLD_ENV=''
OLD_SERVICE=''
REPLACING=0
CONTROLLING=0
WAS_RUNNING=0
WAS_ENABLED=0
COMMITTED=0
RESTORE_FAILED=0
AGENT_INSTALL_LOCK=/var/run/birdbox-agent.install.lock
AGENT_LOCK_HELD=0

backup_file() {
  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
    echo "拒绝替换符号链接或非常规文件 $1" >&2
    return 1
  fi
  if [ ! -e "$1" ]; then return 0; fi
  BACKUP=$(mktemp "$1.birdbox-rollback.XXXXXX") || return 1
  if ! cp -p "$1" "$BACKUP"; then
    rm -f "$BACKUP"
    echo "无法备份 $1" >&2
    return 1
  fi
  printf '%s\\n' "$BACKUP"
}

restore_file() {
  if [ -e "$3" ]; then return 0; fi
  if [ -n "$2" ]; then
    if ! mv -f "$2" "$1"; then
      RESTORE_FAILED=1
      echo "恢复 $1 失败，请保留并检查 $2" >&2
    fi
  elif ! rm -f "$1"; then
    RESTORE_FAILED=1
    echo "清理新安装的 $1 失败" >&2
  fi
}

undo_agent_service() {
  if [ "$INIT" = systemd ]; then
    systemctl stop birdbox-agent >/dev/null 2>&1 || true
    if [ "$WAS_ENABLED" -eq 0 ]; then systemctl disable birdbox-agent >/dev/null 2>&1 || RESTORE_FAILED=1; fi
  else
    "$SERVICE" stop >/dev/null 2>&1 || true
    if [ "$WAS_ENABLED" -eq 0 ]; then "$SERVICE" disable >/dev/null 2>&1 || RESTORE_FAILED=1; fi
  fi
}

resume_agent_service() {
  if [ "$INIT" = systemd ]; then
    systemctl daemon-reload || RESTORE_FAILED=1
    if [ "$WAS_RUNNING" -eq 1 ] && [ "$RESTORE_FAILED" -eq 0 ]; then
      systemctl start birdbox-agent || RESTORE_FAILED=1
      systemctl is-active --quiet birdbox-agent || RESTORE_FAILED=1
    fi
  elif [ "$WAS_RUNNING" -eq 1 ] && [ "$RESTORE_FAILED" -eq 0 ]; then
    "$SERVICE" start || RESTORE_FAILED=1
  fi
}

cleanup() {
  trap - 0
  trap '' 1 2 15
  set +e
  if [ "$COMMITTED" -eq 1 ]; then
    commit_main_config
  else
    if [ "$CONTROLLING" -eq 1 ]; then undo_agent_service; fi
    if [ "$REPLACING" -eq 1 ]; then
      restore_file "$SERVICE" "$OLD_SERVICE" "$SERVICE_TMP"
      restore_file "$ENV_FILE" "$OLD_ENV" "$ENV_TMP"
      restore_file /usr/local/bin/birdbox-agent "$OLD_PROGRAM" "$TMP"
    fi
    if [ -n "\${MAIN_BACKUP:-}" ]; then restore_main_config || RESTORE_FAILED=1; fi
    if [ "$CONTROLLING" -eq 1 ]; then
      resume_agent_service
      if [ "$WAS_RUNNING" -eq 1 ]; then
        echo "请核对旧 Agent 的注册状态。若新凭据已经激活，需从控制器重新生成重装脚本才能回迁。" >&2
      fi
    fi
  fi
  for STAGED in "$TMP" "$CHECKSUM_TMP" "$ENV_TMP" "$SERVICE_TMP"; do
    if [ -n "$STAGED" ]; then rm -f "$STAGED"; fi
  done
  if [ "$AGENT_LOCK_HELD" -eq 1 ]; then
    rmdir "$AGENT_INSTALL_LOCK" || echo "请检查本机 Agent 安装锁：$AGENT_INSTALL_LOCK" >&2
  fi
  if [ "$RESTORE_FAILED" -ne 0 ]; then
    echo "安装回滚未完成，请检查 Agent 服务、BIRD 主配置及保留的备份" >&2
    exit 1
  fi
  for SAVED in "$OLD_PROGRAM" "$OLD_ENV" "$OLD_SERVICE"; do
    if [ -n "$SAVED" ]; then rm -f "$SAVED" || echo "请清理旧安装备份 $SAVED" >&2; fi
  done
}
trap 'cleanup' 0
trap 'exit 1' 1 2 15`;

export const backupAgent = `OLD_PROGRAM=$(backup_file /usr/local/bin/birdbox-agent)
OLD_ENV=$(backup_file "$ENV_FILE")
OLD_SERVICE=$(backup_file "$SERVICE")
if [ "$INIT" = systemd ]; then
  if systemctl is-active --quiet birdbox-agent; then WAS_RUNNING=1; fi
  if systemctl is-enabled --quiet birdbox-agent; then WAS_ENABLED=1; fi
elif [ -x "$SERVICE" ]; then
  if "$SERVICE" running >/dev/null 2>&1; then WAS_RUNNING=1; fi
  if "$SERVICE" enabled >/dev/null 2>&1; then WAS_ENABLED=1; fi
fi`;
