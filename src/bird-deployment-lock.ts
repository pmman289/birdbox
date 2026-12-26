import { createHash } from "node:crypto";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { activeConfigPath } from "./bird-normalize-common.js";
import { configResourcePath, type NodeConfigBundle } from "./config-bundle.js";

export const APPLY_NOT_STARTED = "BIRDBOX_APPLY_NOT_STARTED";
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function deploymentIdentity(node: ManagedNode, bundle: NodeConfigBundle, deploymentId: string) {
  const main = activeConfigPath(node);
  const files = [
    ...bundle.resources.map(item => configResourcePath(node, item.relativePath)),
    ...(bundle.removedResources ?? []).map(item => configResourcePath(node, item)),
    main,
  ];
  const transaction = digest(JSON.stringify([deploymentId, files]));
  const attempt = digest(deploymentId);
  const snapshot = digest(JSON.stringify([files, digest(bundle.main), bundle.resources.map(item => digest(item.content))]));
  return { main, files, transaction, attempt, header: deploymentId ? `v3-${attempt}-${snapshot}` : `v2-${transaction}` };
}
export type DeploymentIdentity = ReturnType<typeof deploymentIdentity>;

/** Use the same stable inode as the Go Agent. Locking the active config
 * itself would lose exclusion at the first atomic rename. Never delete that
 * inode. A minimal shell without flock owns only its own mkdir claim. */
export function birdLock(main: string): string {
  return `lock='${main}.birdbox.lock'
busy='${main}.birdbox.busy'
claimed=0
lock_failed() {
  echo 'BIRD_TRANSACTION_BUSY：配置事务锁不可用，请等待先前的操作结束' >&2
  exit 1
}
release_bird_lock() {
  if [ "$claimed" -eq 1 ]; then
    rmdir "$busy" || echo '配置事务锁目录未清理，请检查节点' >&2
    claimed=0
  fi
}
trap 'release_bird_lock' 0
trap 'exit 1' 1 2 15
if command -v flock >/dev/null 2>&1; then
  if [ ! -d "$lock" ]; then mkdir -m 0755 "$lock" || lock_failed; fi
  test ! -L "$lock" || lock_failed
  exec 9< "$lock"
  flock -n 9 || lock_failed
  test ! -e "$busy" && test ! -L "$busy" || lock_failed
else
  mkdir "$busy" || lock_failed
  claimed=1
  test ! -e "$lock" && test ! -L "$lock" || lock_failed
fi`;
}

/** Read terminal records before installing an apply failure trap. A busy
 * writer or an unreadable record means "unknown", never "untouched". */
export function checkClosedDeployment(tags: DeploymentIdentity, rollback: boolean): string {
  const { main, attempt } = tags;
  const reject = "echo '部署已经回滚，拒绝迟到的暂存或应用' >&2; exit 1";
  return `closed='${main}.rollback.closed'
test ! -L "$closed" || exit 1
if [ -e "$closed" ]; then
  test -f "$closed" && test -r "$closed" || exit 1
  while IFS= read -r final; do
    case "$final" in
      'untouched-${attempt}') ${rollback ? `echo '${APPLY_NOT_STARTED}'; exit 0` : reject} ;;
      'restored-${attempt}') ${rollback ? "exit 0" : reject} ;;
    esac
  done < "$closed"
fi`;
}

export function closeDeployment(tags: DeploymentIdentity, status: "untouched" | "restored"): string {
  // A single atomic rename covers the current ID and the bounded history.
  // Explicit error checks are necessary when called from the failure trap.
  return `(
  terminal=$(mktemp '${tags.main}.rollback.closed.XXXXXX') || exit 1
  trap 'rm -f "$terminal"' 0
  trap 'exit 1' 1 2 15
  if [ -f "$closed" ]; then tail -n 127 "$closed" > "$terminal" || exit 1; fi
  printf '%s\\n' '${status}-${tags.attempt}' >> "$terminal" || exit 1
  mv -f "$terminal" "$closed" || exit 1
)`;
}

export function stageGuard(main: string, tags?: DeploymentIdentity): string {
  return [
    birdLock(main),
    ...(tags ? [
      checkClosedDeployment(tags, false),
      `if [ -f '${main}.rollback.id' ] && [ ! -L '${main}.rollback.id' ]; then
  IFS= read -r stage_header < '${main}.rollback.id' || exit 1
  case "$stage_header" in
    'v3-${tags.attempt}-'*) test "$stage_header" = '${tags.header}' || exit 1 ;;
    'staged-${tags.attempt}')
      prior_stage=$(cat '${main}.rollback.id')
      test "$prior_stage" = 'staged-${tags.attempt}' || test "$prior_stage" = 'staged-${tags.attempt}
${tags.header}' || { echo '同次部署的候选配置已变化' >&2; exit 1; } ;;
  esac
fi`,
    ] : []),
  ].join("\n");
}
