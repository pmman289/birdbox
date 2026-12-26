import { createHash } from "node:crypto";
import path from "node:path";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { includeChecks } from "./bird-include.js";
import { activeConfigPath, normalizeAbsolutePath, RUNTIME } from "./bird-normalize-common.js";
import { configResourcePath, type NodeConfigBundle } from "./config-bundle.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function versionName(name: string, text: string, resource = false): string {
  const prefix = resource ? name.replace(/\.conf$/, "") : name;
  return `${prefix}.${digest(text).slice(0, 16)}.conf`;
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
      test "$(readlink "$1.candidate")" = "$2" || return 1
    fi
  fi
  if [ -n "$3" ] && command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum < "$1.candidate") || return 1
    test "\${actual%% *}" = "$3" || return 1
  fi
}
`.trim();

function reloadCommand(node: ManagedNode): string {
  if (node.deploymentMode === "include") {
    return `birdc -s '${node.socketPath}' 'configure check' && birdc -s '${node.socketPath}' configure`;
  }
  const socket = normalizeAbsolutePath(RUNTIME.socketPath, "BIRD 控制套接字", "");
  const pid = normalizeAbsolutePath(RUNTIME.pidPath, "BIRD PID 文件", "");
  return `if [ ! -f "$main" ]; then
    if [ -S '${socket}' ]; then birdc -s '${socket}' down; fi
  elif [ -S '${socket}' ] && birdc -s '${socket}' 'show status' >/dev/null 2>&1; then
    birdc -s '${socket}' configure
  else
    rm -f '${socket}' '${pid}' || return 1
    bird -c "$main" -s '${socket}' -P '${pid}' -u bird -g bird
  fi`;
}

function writeTransactionMarker(main: string, value: string, backupHeader?: string): string {
  const stamp = `printf '%s\\n' '${value}' > "$marker"`;
  const record = backupHeader ? `if command -v sha256sum >/dev/null 2>&1; then
    printf '%s\\n' '${backupHeader}' > "$marker"
    backup_digests >> "$marker" || exit 1
  else
    ${stamp}
  fi` : stamp;
  return `(
  test ! -L '${main}.rollback.id' && test ! -d '${main}.rollback.id' || exit 1
  marker=$(mktemp '${main}.rollback.id.XXXXXX')
  trap 'rm -f "$marker"' 0
  trap 'exit 1' 1 2 15
  ${record}
  mv -f "$marker" '${main}.rollback.id'
)`;
}

/** While this marker survives, no active file has been switched. */
export function markDeploymentStaged(main: string, deploymentId: string): string {
  const attempt = digest(deploymentId);
  // Replaying the same forward plan must not turn its existing backup
  // marker into a staged-only marker, even if the first reply was lost.
  return `(
  if [ -f '${main}.rollback.id' ] && [ ! -L '${main}.rollback.id' ]; then
    IFS= read -r header < '${main}.rollback.id' || exit 1
    case "$header" in 'v3-${attempt}-'*) exit 0 ;; esac
  fi
  ${writeTransactionMarker(main, `staged-${attempt}`)}
)`;
}

export const APPLY_NOT_STARTED = "BIRDBOX_APPLY_NOT_STARTED";

/** Save every path before switching the first one, in either direction. */
export function birdFileTransaction(
  node: ManagedNode, bundle: NodeConfigBundle, action: "apply" | "rollback", deploymentId = "",
): string {
  const include = node.deploymentMode === "include";
  const main = activeConfigPath(node);
  const directory = path.posix.dirname(main);
  const resource = (name: string) => configResourcePath(node, name);
  const updates = bundle.resources.map(item => ({
    file: resource(item.relativePath), text: item.content,
    link: `versions/${versionName(item.relativePath, item.content, true)}`,
  }));
  const removed = (bundle.removedResources ?? []).map(resource);
  const files = [...updates.map(item => item.file), ...removed, main];
  const transaction = digest(JSON.stringify([deploymentId, files]));
  const attempt = digest(deploymentId);
  const snapshot = digest(JSON.stringify([files, digest(bundle.main), updates.map(item => digest(item.text))]));
  const header = deploymentId ? `v3-${attempt}-${snapshot}` : `v2-${transaction}`;
  const apply = action === "apply";
  const backup = apply ? "rollback" : "recovery";
  const link = include ? (bundle.main ? `versions/${versionName(path.posix.basename(main), bundle.main)}` : "") : "regular";

  return [
    "set -eu", "umask 0077", `main='${main}'`, `files='${files.join(" ")}'`,
    `verify_link_content=${deploymentId ? 1 : 0}`,
    fileOperations,
    `reload_bird() {
  ${reloadCommand(node)}
}`,
    // The failure trap is active during the switch and the reload. Try all
    // paths even when restoring one of them encounters a filesystem error.
    `switching=0
restored=1
finish() {
  result=$?
  trap - 0 1 2 15
  set +e
  if [ "$result" -ne 0 ]; then
    if [ "$switching" -eq 1 ]; then
      for active in $files; do
        restore_path "$active" "$active.${backup}" || { restored=0; echo "无法恢复 $active" >&2; }
      done
      reload_bird >/dev/null || { restored=0; echo "无法重新加载原 BIRD 配置" >&2; }
    ${apply ? `else
      echo '${APPLY_NOT_STARTED}' >&2` : ""}
    fi
  fi
  ${apply ? "" : `if [ "$switching" -eq 1 ] && [ "$restored" -eq 1 ]; then
    for active in $files; do rm -f "$active.recovery" "$active.recovery.missing"; done
  fi`}
  exit "$result"
}
trap finish 0
trap 'exit 1' 1 2 15`,
    ...(files.length > 1 ? [`test ! -L '${directory}/resources' || { echo '资源目录不能是符号链接' >&2; exit 1; }`] : []),
    ...(apply ? [
      // Run these on the same SSH connection as the switch, after installing
      // the failure trap but before replacing any previous rollback files.
      ...(include ? includeChecks(node) : []),
      verifyCandidate,
      ...[...updates, { file: main, text: bundle.main, link }].map(item =>
        `check_candidate '${item.file}' '${item.link}' '${item.text ? digest(item.text) : ""}' || { echo '候选配置缺少文件或已变化：${item.file}' >&2; exit 1; }`),
      ...(removed.length ? [`mkdir -p '${directory}/resources'`] : []),
      // The staged marker stays readable until all backups are complete.
    ] : [
      'test -f "$main.rollback.id" && test ! -L "$main.rollback.id" || { echo "缺少回滚记录" >&2; exit 1; }',
      'saved=$(cat "$main.rollback.id")',
      ...(deploymentId ? [`if [ "$saved" = 'staged-${attempt}' ]; then echo '${APPLY_NOT_STARTED}'; exit 0; fi`] : []),
      // Keep accepting the original one-line record on older installations.
      `case "$saved" in
  '${transaction}')
    for active in $files; do check_backup "$active.rollback" || { echo "缺少回滚文件 $active" >&2; exit 1; }; done ;;
  'v2-${transaction}'*)
    verify_link_content=0
    actual=$(backup_digests) || { echo '无法校验回滚文件' >&2; exit 1; }
    test "$saved" = "v2-${transaction}
$actual" || { echo '回滚文件内容已变化' >&2; exit 1; } ;;
  ${deploymentId ? `'${header}'*)
    actual=$(backup_digests) || { echo '无法校验回滚文件' >&2; exit 1; }
    test "$saved" = "${header}
$actual" || { echo '回滚文件内容已变化' >&2; exit 1; } ;;` : ""}
  *) echo '回滚记录与部署不匹配' >&2; exit 1 ;;
esac`,
    ]),
    ...(apply ? [
      "reuse=0",
      ...(deploymentId ? [`if [ -f "$main.rollback.id" ] && [ ! -L "$main.rollback.id" ]; then
  saved=$(cat "$main.rollback.id")
  case "$saved" in
    'v3-${attempt}-'*)
      actual=$(backup_digests) || { echo '无法校验回滚文件' >&2; exit 1; }
      test "$saved" = "${header}
$actual" || { echo '同次部署的候选配置或回滚内容已变化' >&2; exit 1; }
      reuse=1 ;;
  esac
fi`] : []),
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
  ].join("\n");
}
