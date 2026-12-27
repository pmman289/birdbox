import path from "node:path";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { ACTIVE_BIRD_INCLUDE_AWK, includeChecks } from "./bird-include.js";
import { activeConfigPath, normalizeAbsolutePath, RUNTIME } from "./bird-normalize-common.js";
import { stoppedBirdCommand } from "./bird-service-command.js";
import { configResourcePath, type NodeConfigBundle } from "./config-bundle.js";

import { APPLY_NOT_STARTED, birdLock, checkClosedDeployment, closeDeployment, deploymentIdentity, digest, type DeploymentIdentity } from "./bird-deployment-lock.js";

export { APPLY_NOT_STARTED };

export function versionName(name: string, text: string, resource = false, alternate = false): string {
  const prefix = resource ? name.replace(/\.conf$/, "") : name;
  return `${prefix}.${alternate ? digest(text).slice(16, 32) : digest(text).slice(0, 16)}.conf`;
}

/** Keep the last good version available even when a later preview fails. */
export function pruneStagedVersions(active: string, prefix: string): string {
  const suffix = "[0123456789abcdef]".repeat(16);
  return `current_file=$(readlink -f '${active}' 2>/dev/null || true)
candidate_file=$(readlink -f '${active}.candidate' 2>/dev/null || true)
rollback_file=$(readlink -f '${active}.rollback' 2>/dev/null || true)
recovery_file=$(readlink -f '${active}.recovery' 2>/dev/null || true)
for file in '${prefix}.'${suffix}.conf '${prefix}.'${suffix}.conf.tmp; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  [ ! -L '${path.posix.dirname(prefix)}' ] || continue
  resolved=$(readlink -f "$file") || continue
  case "$resolved" in "$current_file"|"$candidate_file"|"$rollback_file"|"$recovery_file") continue ;; esac
  rm -f -- "$file"
done`;
}

// The commands run on either a local legacy node or a remote POSIX shell.
// A missing file is explicit, so losing a backup never means "delete active".
// No configuration contents, passwords or raw deployment IDs travel in argv.
const fileOperations = `
copy_path() {
  rm -f "$2.switch" || return 1
  if [ -L "$1" ]; then
    target=$(readlink "$1") || return 1
    ln -s -- "$target" "$2.switch" || return 1
  else
    test -f "$1" && cp -p "$1" "$2.switch" || return 1
  fi
  test ! -d "$2" && mv -f "$2.switch" "$2"
}
save_path() {
  test ! -d "$1" || return 1
  rm -f "$2" "$2.missing" || return 1
  if [ -L "$1" ] || [ -f "$1" ]; then
    copy_path "$1" "$2"
  elif [ ! -e "$1" ]; then
    : > "$2.missing"
  else
    return 1
  fi
}
check_backup() {
  test ! -L "$1.missing" || return 1
  if [ -L "$1" ] || [ -f "$1" ]; then
    test ! -e "$1.missing"
  else
    test ! -e "$1" && test -f "$1.missing" && test ! -s "$1.missing"
  fi
}
backup_digests() {
  for active_file in $files; do
    backup_file=$active_file.rollback
    check_backup "$backup_file" || return 1
    if [ -L "$backup_file" ]; then
      link_value=$(readlink "$backup_file") || return 1
      digest=$(printf '%s' "$link_value" | sha256sum) || return 1
      printf 'link %s\\n' "\${digest%% *}"
      if [ "$verify_link_content" = 1 ]; then
        test -f "$backup_file" || return 1
        digest=$(sha256sum < "$backup_file") || return 1
        printf 'content %s\\n' "\${digest%% *}"
      fi
    elif [ -f "$backup_file" ]; then
      digest=$(sha256sum < "$backup_file") || return 1
      printf 'file %s\\n' "\${digest%% *}"
    else
      printf 'missing\\n'
    fi || return 1
  done
}
restore_path() {
  check_backup "$2" || return 1
  if [ -f "$2.missing" ]; then
    rm -f "$1"
  else
    copy_path "$2" "$1"
  fi
}
`.trim();

const verifyCandidate = `
check_candidate() {
  test -f "$1.candidate" && test -r "$1.candidate" || return 1
  if [ "$2" = regular ]; then
    test ! -L "$1.candidate" || return 1
  else
    test -L "$1.candidate" || return 1
    if [ -n "$2" ]; then
      link_target=$(readlink "$1.candidate") || return 1
      test "$link_target" = "$2" || { test -n "$4" && test "$link_target" = "$4"; } || return 1
      test ! -L "$(dirname "$1")/$link_target" || return 1
    fi
  fi
  if [ -n "$3" ]; then
    if command -v sha256sum >/dev/null 2>&1; then
      actual=$(sha256sum < "$1.candidate") || return 1
      test "\${actual%% *}" = "$3" || return 1
    elif command -v openssl >/dev/null 2>&1; then
      actual=$(openssl dgst -sha256 < "$1.candidate") || return 1
      test "\${actual##* }" = "$3" || return 1
    else return 1; fi
  fi
}
`.trim();

function legacyControlPaths() {
  return {
    socket: normalizeAbsolutePath(RUNTIME.socketPath, "BIRD 控制套接字", ""),
    pid: normalizeAbsolutePath(RUNTIME.pidPath, "BIRD PID 文件", ""),
  };
}

/** A legacy daemon reloads its original file. A healthy socket cannot prove
 * that the current controller runtime directory still holds that file. */
export function legacyInstanceMismatch(node: ManagedNode): string | null {
  if (node.deploymentMode !== "legacy") return null;
  if (node.generatedConfigPath !== activeConfigPath(node)) {
    return "旧节点保存的整文件配置路径与控制器 BIRDBOX_RUNTIME_DIR 不一致，请核对原实例并恢复原配置目录后重试";
  }
  const { socket, pid } = legacyControlPaths();
  if (node.socketPath !== socket || socket === pid) {
    return "旧节点 Socket 与控制器路径不一致或与 PID 路径冲突，请核对原实例和 BIRDBOX_SOCKET_PATH、BIRDBOX_PID_PATH";
  }
  return null;
}

/** Legacy SSH still owns the inventory until Agent promotion commits, but
 * must never overwrite a main file the operator has already split. */
export function legacyIncludeGuard(main: string): string {
  return `if [ -e '${main}' ] || [ -L '${main}' ]; then
  test -f '${main}' && test -r '${main}' || { echo '无法读取旧 BIRD 主配置' >&2; exit 1; }
  if awk -v target='${main}.agent.conf' '${ACTIVE_BIRD_INCLUDE_AWK}' '${main}'; then
    echo '旧主配置已启用 Agent Include，拒绝整文件覆盖。请先完成 Agent 切换，或核实后恢复原主配置' >&2
    exit 1
  else
    test "$?" -eq 1 || { echo '无法检查旧主配置的 Agent Include' >&2; exit 1; }
  fi
fi`;
}

/** A new configure silently discards a pending automatic undo. Keep the
 * check under the same lock as the write. A stopped legacy instance has
 * no running configuration. Recovery can still stop an inaccessible unit. */
export function stableBirdCommand(node: ManagedNode, rescue = false): string {
  const probe = `birdc -s '${node.socketPath}' -v 'configure status'`;
  const required = rescue ? ":" : "echo '无法核实 BIRD 运行配置，请先检查服务和控制通道' >&2; exit 1";
  return `if [ -S '${node.socketPath}' ]; then
  if bird_readiness=$(${probe}); then
    case "$bird_readiness" in
      *"Configuration unconfirmed"*) echo 'BIRD 正在等待重载确认，请先确认或撤销运行配置' >&2; exit 1 ;;
      *"Daemon is up and running"*) : ;;
      *) echo 'BIRD 配置状态未就绪，请等待重载完成后重试' >&2; exit 1 ;;
    esac
  else
    ${required}
  fi
else
  ${node.deploymentMode === "legacy" ? ":" : required}
fi`;
}

function reloadFunctions(node: ManagedNode): string {
  if (node.deploymentMode === "include") {
    return `reload_bird() {
  birdc -s '${node.socketPath}' 'configure check' && birdc -s '${node.socketPath}' configure
}`;
  }
  const { socket, pid } = legacyControlPaths();
  // A failed probe is not evidence of a stopped daemon. Recheck while
  // holding the transaction lock, including when finish runs under set +e.
  // A failed start can have forked already. Never retry it in the exit trap.
  const directories = [...new Set([path.posix.dirname(socket), path.posix.dirname(pid)])];
  return `legacy_state=unchecked
check_legacy_instance() {
  for runtime_dir in ${directories.map(dir => `'${dir}'`).join(" ")}; do
    if [ ! -d "$runtime_dir" ] || [ ! -x "$runtime_dir" ]; then
      echo "无法检查 BIRD 运行目录，请核对挂载和访问权限：$runtime_dir" >&2
      return 1
    fi
  done
  if [ -L '${socket}' ] || [ -L '${pid}' ] || { [ -e '${pid}' ] && [ ! -f '${pid}' ]; }; then
    echo 'BIRD Socket 或 PID 文件类型异常，请核对运行目录和挂载' >&2
    return 1
  fi
  if [ -S '${socket}' ]; then
    case "$legacy_state" in
      unchecked|running) ;;
      *) echo '部署期间出现新的 BIRD Socket，请核对运行实例' >&2; return 1 ;;
    esac
    birdc -s '${socket}' 'show status' >/dev/null 2>&1 || {
      echo 'BIRD 控制 Socket 存在但状态查询失败，请核对进程和访问权限' >&2
      return 1
    }
    legacy_state=running
  elif [ -e '${socket}' ] || [ -e '${pid}' ] || [ "$legacy_state" = running ] || [ "$legacy_state" = starting ]; then
    echo '无法确认 BIRD 已停止，请核对控制 Socket、PID 文件和原进程' >&2
    return 1
  else
    legacy_state=stopped
  fi
}
reload_bird() {
  check_legacy_instance || return 1
  if [ -f "$main" ]; then
    if [ "$legacy_state" = running ]; then
      birdc -s '${socket}' configure
    elif [ "\${1:-}" != recovery ]; then
      legacy_state=starting
      bird -c "$main" -s '${socket}' -P '${pid}' -u bird -g bird 9<&-
    fi
  elif [ -e "$main" ] || [ -L "$main" ]; then
    echo '主配置类型异常，请核对原文件' >&2
    return 1
  elif [ "$legacy_state" = running ]; then
    birdc -s '${socket}' down
  fi
}`;
}

function writeTransactionMarker(main: string, value: string, backupHeader?: string, stageHeader?: string): string {
  const stamp = `printf '%s\\n' '${value}' > "$marker" || exit 1`;
  const record = backupHeader ? `if command -v sha256sum >/dev/null 2>&1; then
    printf '%s\\n' '${backupHeader}' > "$marker" || exit 1
    backup_digests >> "$marker" || exit 1
  else
    ${stamp}
  fi` : stamp;
  return `(
  test ! -L '${main}.rollback.id' && test ! -d '${main}.rollback.id' || exit 1
  marker=$(mktemp '${main}.rollback.id.XXXXXX') || exit 1
  trap 'rm -f "$marker"' 0
  trap 'exit 1' 1 2 15
  ${record}
  ${stageHeader ? `printf '%s\\n' '${stageHeader}' >> "$marker" || exit 1` : ""}
  mv -f "$marker" '${main}.rollback.id' || exit 1
)`;
}

/** A replay may not consume the first successful backup, even on a minimal
 * node that wrote a v1 one-line record because sha256sum was unavailable. */
export function markDeploymentStaged(tags: DeploymentIdentity): string {
  const { main, attempt, transaction, header } = tags;
  return `(
  if [ -f '${main}.rollback.id' ] && [ ! -L '${main}.rollback.id' ]; then
    IFS= read -r header < '${main}.rollback.id' || exit 1
    case "$header" in
      'v3-${attempt}-'*) exit 0 ;;
      '${transaction}'|'v2-${transaction}') exit 0 ;;
    esac
  fi
  ${writeTransactionMarker(main, `staged-${attempt}`, undefined, header)}
)`;
}

/** Check the stage/backup under the same lock as the switch. Old one-line
 * and v2 markers are accepted only for the exact deployment and path set. */
function checkTransaction(tags: DeploymentIdentity, apply: boolean, identified: boolean): string {
  if (apply && !identified) return "never_started=1";
  const { attempt, header, transaction } = tags;
  const staged = !identified ? "" : `'staged-${attempt}'|'staged-${attempt}
${header}')
    ${apply ? "never_started=1" : `${closeDeployment(tags, "untouched")}
    echo '${APPLY_NOT_STARTED}'
    exit 0`} ;;`;
  return `test -f "$main.rollback.id" && test ! -L "$main.rollback.id" || { echo "缺少回滚记录" >&2; exit 1; }
saved=$(cat "$main.rollback.id")
case "$saved" in
  ${staged}
  '${transaction}')
    for active in $files; do check_backup "$active.rollback" || { echo "缺少回滚文件 $active" >&2; exit 1; }; done
    ${apply ? "reuse=1" : ":"} ;;
  'v2-${transaction}'*)
    verify_link_content=0
    actual=$(backup_digests) || { echo '无法校验回滚文件' >&2; exit 1; }
    test "$saved" = "v2-${transaction}
$actual" || { echo '回滚文件内容已变化' >&2; exit 1; }
    ${apply ? "reuse=1" : ":"} ;;
  ${identified ? `'${header}'*)
    actual=$(backup_digests) || { echo '无法校验回滚文件' >&2; exit 1; }
    test "$saved" = "${header}
$actual" || { echo '回滚文件内容已变化' >&2; exit 1; }
    ${apply ? "reuse=1" : ":"} ;;` : ""}
  *) echo '回滚记录与部署不匹配' >&2; exit 1 ;;
esac`;
}

function finishTransaction(tags: DeploymentIdentity, apply: boolean, identified: boolean): string {
  const backup = apply ? "rollback" : "recovery";
  // Never send the untouched sentinel before the terminal record is durable.
  // A competing process, a missing marker or an existing backup is ambiguous.
  const neverStarted = !apply ? "" : `elif [ "$never_started" -eq 1 ]; then
      ${identified ? `${closeDeployment(tags, "untouched")} && ` : ""}echo '${APPLY_NOT_STARTED}' >&2`;
  return `switching=0
restored=1
${apply ? "never_started=0\nreuse=0" : "completed=0"}
finish() {
  result=$?
  trap - 0 1 2 15
  set +e
  if [ "$result" -ne 0 ]; then
    if [ "$switching" -eq 1 ]; then
      for active in $files; do
        restore_path "$active" "$active.${backup}" || { restored=0; echo "无法恢复 $active" >&2; }
      done
      reload_bird recovery >/dev/null || { restored=0; echo "无法重新加载原 BIRD 配置" >&2; }
    ${neverStarted}
    fi
  fi
  ${apply ? `if [ "$restored" -ne 1 ]; then echo '原配置恢复未完成，请保留部署日志并重试回滚' >&2; fi` : `if [ "$restored" -eq 1 ] && { [ "$switching" -eq 1 ] || [ "$completed" -eq 1 ]; }; then
    for active in $files; do rm -f "$active.recovery" "$active.recovery.missing"; done
  fi`}
  release_bird_lock
  exit "$result"
}
trap finish 0
trap 'exit 1' 1 2 15`;
}

/** Save every path before switching the first one, in either direction. */
export function birdFileTransaction(
  node: ManagedNode, bundle: NodeConfigBundle, action: "apply" | "rollback", deploymentId = "", offline = false,
): string {
  // Direct template callers must not write a lock or terminal marker in an
  // unrelated runtime directory, even for an old, staged-only transaction.
  const mismatch = legacyInstanceMismatch(node);
  if (mismatch) return `set -eu
check_legacy_instance() {
  echo '${mismatch}' >&2
  return 1
}
check_legacy_instance || exit 1`;
  const tags = deploymentIdentity(node, bundle, deploymentId);
  const { main, files, transaction, header } = tags;
  const directory = path.posix.dirname(main);
  const updates = bundle.resources.map(item => ({
    file: configResourcePath(node, item.relativePath), text: item.content,
    link: `versions/${versionName(item.relativePath, item.content, true)}`,
    alternate: `versions/${versionName(item.relativePath, item.content, true, true)}`,
  }));
  const removed = (bundle.removedResources ?? []).map(name => configResourcePath(node, name));
  const include = node.deploymentMode === "include";
  const apply = action === "apply";
  const backup = apply ? "rollback" : "recovery";
  const alternate = include && bundle.main ? `versions/${versionName(path.posix.basename(main), bundle.main, false, true)}` : "";
  const link = include ? (bundle.main ? `versions/${versionName(path.posix.basename(main), bundle.main)}` : "") : "regular";
  return [
    "set -eu", "umask 0077", `main='${main}'`, `files='${files.join(" ")}'`,
    birdLock(main),
    ...(deploymentId ? [checkClosedDeployment(tags, !apply)] : []),
    `verify_link_content=${deploymentId ? 1 : 0}`,
    fileOperations,
    offline ? `reload_bird() {
  if [ "\${1:-}" = recovery ]; then return 0; fi
  ${apply ? `bird -p -c '${node.mainConfigPath}' || return 1` : ":"}
  ${stoppedBirdCommand(node)}
}` : reloadFunctions(node),
    finishTransaction(tags, apply, !!deploymentId),
    ...(files.length > 1 ? [`test ! -L '${directory}/resources' || { echo '资源目录不能是符号链接' >&2; exit 1; }`] : []),
    checkTransaction(tags, apply, !!deploymentId),
    ...(!include ? [legacyIncludeGuard(main), "check_legacy_instance || exit 1"] : []),
    ...(offline ? [stoppedBirdCommand(node)] : []),
    ...(apply ? [
      ...(include ? includeChecks(node) : []),
      ...(!offline ? [stableBirdCommand(node)] : []),
      verifyCandidate,
      ...[...updates, { file: main, text: bundle.main, link, alternate }].map(item =>
        `check_candidate '${item.file}' '${item.link}' '${item.text ? digest(item.text) : ""}' '${item.alternate}' || { echo '候选配置缺少文件或已变化：${item.file}' >&2; exit 1; }`),
      ...(removed.length ? [`mkdir -p '${directory}/resources'`] : []),
      'if [ "$reuse" -eq 0 ]; then',
    ] : []),
    `for active in $files; do save_path "$active" "$active.${backup}"; done`,
    ...(apply ? [
      writeTransactionMarker(main, transaction, header),
      "fi",
      "switching=1",
      ...updates.map(({ file }) => `copy_path '${file}.candidate' '${file}'`),
      ...removed.map(file => `rm -f '${file}'`),
      'copy_path "$main.candidate" "$main"',
    ] : [
      "switching=1",
      'for active in $files; do restore_path "$active" "$active.rollback"; done',
    ]),
    "reload_bird",
    ...(!apply ? [
      // A failed terminal write must leave the restored configuration live
      // and the journal retryable, not reinstate an uncommitted deployment.
      "switching=0",
      ...(deploymentId ? [closeDeployment(tags, "restored")] : []),
      "completed=1",
    ] : []),
  ].join("\n");
}
