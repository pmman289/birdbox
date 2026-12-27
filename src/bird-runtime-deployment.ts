import path from "node:path";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { ACTIVE_BIRD_INCLUDE_AWK, activeDeviceCheckCommand, includeChecks, validateManagedPaths } from "./bird-include.js";
import {
  APPLY_NOT_STARTED, birdFileTransaction, legacyIncludeGuard, legacyInstanceMismatch,
  markDeploymentStaged, pruneStagedVersions, stableBirdCommand, versionName,
} from "./bird-file-transaction.js";
import { stoppedBirdCommand } from "./bird-service-command.js";
import { deploymentIdentity, stageGuard, type DeploymentIdentity } from "./bird-deployment-lock.js";
import { activeConfigPath, assertValidation, normalizeNode } from "./bird-normalize-common.js";
import { configBundle, configResourcePath, type NodeConfigBundle } from "./config-bundle.js";
import { executeNodeCommand, executeNodeRpc, type NodeCommandResult } from "./node-executor.js";

// OpenWrt BusyBox images may omit the stat applet. Keep ownership discovery
// numeric so resource deployment can still use chgrp with the socket GID.
const REMOTE_FILE_GID_HELPER = `
file_gid() {
  if command -v stat >/dev/null 2>&1; then
    stat -c '%g' "$1"
  else
    LC_ALL=C ls -ldn "$1" | awk 'NR == 1 { print $4; exit }'
  fi
}
`.trim();

function deploymentNode(input: unknown): ManagedNode {
  const node = normalizeNode(input);
  if (node.deploymentMode === "include") validateManagedPaths(node);
  return node;
}

function transactionResult(result: NodeCommandResult): NodeCommandResult {
  if (!result.ok && /^BIRD_TRANSACTION_BUSY：/m.test(result.stderr)) return { ...result, code: "BIRD_TRANSACTION_BUSY" };
  return result;
}

function rejectMismatchedInstance(node: ManagedNode, action: "stage" | "apply" | "rollback"): NodeCommandResult | null {
  const stderr = legacyInstanceMismatch(node);
  // A refused apply sent nothing. A refused rollback still needs recovery
  // after the operator restores the original paths.
  return stderr ? {
    ok: false, stdout: "", stderr, code: action === "apply" ? "APPLY_NOT_STARTED" : "LEGACY_INSTANCE_MISMATCH",
  } : null;
}

/** Legacy installations may supply an existing directory with operator-owned
 * permissions. Only set owner and mode on a newly created runtime directory.
 * The first resource transfer may precede the main-file transfer. */
function legacyDirectory(directory: string): string {
  return `if [ ! -d '${directory}' ]; then
  if [ "$(id -u)" -eq 0 ]; then
    install -d -o bird -g bird -m 0750 '${directory}'
  else
    (umask 0027; mkdir -p '${directory}')
  fi
fi
test -w '${directory}'`;
}

export async function checkIncludeNodeAccess(nodeInput: unknown, signal?: AbortSignal): Promise<NodeCommandResult> {
  const node = deploymentNode(nodeInput);
  assertValidation(node.deploymentMode === "include", "只有 Include 节点需要执行接入检查");
  if (node.transport === "agent") {
    return executeNodeRpc(node, "bird.access", {
      mainConfigPath: node.mainConfigPath,
      generatedConfigPath: node.generatedConfigPath,
      socketPath: node.socketPath,
    }, 20_000, signal);
  }
  const directory = path.posix.dirname(node.generatedConfigPath);
  const command = [
    "set -eu",
    `test -S '${node.socketPath}' || { echo 'BIRD 控制 Socket 不存在：${node.socketPath}' >&2; exit 1; }`,
    `test -r '${node.mainConfigPath}' || { echo 'SSH 用户无法读取 BIRD 主配置：${node.mainConfigPath}' >&2; exit 1; }`,
    `test -d '${directory}' || { echo 'Birdbox 配置目录不存在：${directory}' >&2; exit 1; }`,
    `test -w '${directory}' || { echo 'SSH 用户无法写入 Birdbox 配置目录：${directory}' >&2; exit 1; }`,
    // generated.conf is controller-owned output, but older installations may
    // have it as a regular file after manual edits; read access is sufficient
    // because stage/apply will replace it atomically with the new candidate.
    `[ ! -e '${node.generatedConfigPath}' ] || test -r '${node.generatedConfigPath}' || { echo 'SSH 用户无法读取 Birdbox 生成配置：${node.generatedConfigPath}' >&2; exit 1; }`,
    ...includeChecks(node),
    `birdc -s '${node.socketPath}' 'show status' || { echo 'SSH 用户无法访问 BIRD 控制 Socket：${node.socketPath}' >&2; exit 1; }`,
    "printf '\n---BIRDBOX-ACCESS---\n'",
    "id -un",
    "id -Gn",
  ].join("\n");
  return executeNodeCommand(node, command, { timeout: 12_000, signal });
}

/** Stage a content-addressed version without touching the active path. */
function stageVersion(active: string, content: string, resource: boolean): string[] {
  const versions = path.posix.join(path.posix.dirname(active), "versions");
  const prefix = resource ? path.posix.basename(active, ".conf") : path.posix.basename(active);
  const name = versionName(path.posix.basename(active), content, resource);
  const alternate = versionName(path.posix.basename(active), content, resource, true);
  return [
    `test ! -L '${versions}' || { echo '版本目录不能是符号链接' >&2; exit 1; }`,
    `mkdir -p '${versions}'`,
    `chgrp "$bird_group" '${versions}'`,
    `chmod 0750 '${versions}'`,
    pruneStagedVersions(active, `${versions}/${prefix}`),
    `tmp=$(mktemp '${versions}/${name}.XXXXXX')`,
    `trap 'rm -f "$tmp"; release_bird_lock' 0`,
    "trap 'exit 1' 1 2 15",
    'cat > "$tmp"',
    'chgrp "$bird_group" "$tmp"',
    'chmod 0640 "$tmp"',
    // Reusing a digest must never replace the inode behind a live symlink.
    `same_version() {
  if command -v cmp >/dev/null 2>&1; then
    cmp -s "$tmp" "$version"
  elif command -v sha256sum >/dev/null 2>&1; then
    expected=$(sha256sum < "$tmp") || return 1
    actual=$(sha256sum < "$version") || return 1
    test "$expected" = "$actual"
  else
    echo '缺少 cmp 或 sha256sum，无法校验现有配置版本' >&2
    return 1
  fi
}
chosen=
for name in '${name}' '${alternate}'; do
  version='${versions}/'"$name"
  test ! -L "$version" || continue
  if [ -e "$version" ]; then
    test -f "$version" && same_version || continue
  else
    ln "$tmp" "$version"
  fi
  chosen=$name
  break
done
test -n "$chosen" || { echo '不可变配置版本内容已变化' >&2; exit 1; }
rm -f "$tmp"`,
    `test ! -d '${active}.candidate' || exit 1`,
    `ln -sfn "versions/$chosen" '${active}.candidate'`,
    "trap 'release_bird_lock' 0",
  ];
}

async function stageResourceFiles(node: ManagedNode, bundle: NodeConfigBundle, directory: string, offline: boolean, tags?: DeploymentIdentity, signal?: AbortSignal): Promise<NodeCommandResult> {
  const resources = path.posix.join(directory, "resources");
  for (const [index, resource] of bundle.resources.entries()) {
    signal?.throwIfAborted();
    const active = path.posix.join(resources, resource.relativePath);
    const result = await executeNodeCommand(node, [
      "set -eu", "umask 0077",
      ...(node.deploymentMode === "legacy" && index === 0 ? [legacyDirectory(directory)] : []),
      stageGuard(activeConfigPath(node), tags),
      ...(offline && !index ? [stoppedBirdCommand(node)] : tags && !index ? [stableBirdCommand(node)] : []),
      ...(node.deploymentMode === "legacy" ? [legacyIncludeGuard(activeConfigPath(node))] : []),
      REMOTE_FILE_GID_HELPER,
      offline ? "bird_group=$(id -g bird) || exit 1"
        : node.deploymentMode === "include"
        ? `test -S '${node.socketPath}' && bird_group=$(file_gid '${node.socketPath}') || exit 1`
        : `if [ "$(id -u)" -eq 0 ]; then if [ -S '${node.socketPath}' ]; then bird_group=$(file_gid '${node.socketPath}'); else bird_group=$(id -g bird); fi; else bird_group=$(id -g); fi`,
      `case "$bird_group" in ''|*[!0-9]*) exit 1 ;; esac`,
      `test ! -L '${resources}' || { echo '资源目录不能是符号链接' >&2; exit 1; }`,
      `mkdir -p '${resources}'`,
      `chgrp "$bird_group" '${resources}'`,
      `chmod 0750 '${resources}'`,
      ...stageVersion(active, resource.content, true),
    ].join("\n"), { timeout: 15_000, input: resource.content, signal });
    signal?.throwIfAborted();
    if (!result.ok) return transactionResult(result);
  }
  return { ok: true, stdout: "", stderr: "" };
}

/** Validate a temporary include graph. The live resources are never switched during a check. */
function checkStagedFiles(node: ManagedNode, active: string, bundle: NodeConfigBundle): string[] {
  const include = node.deploymentMode === "include";
  const directory = path.posix.dirname(active);
  const paths = bundle.resources.map(file => configResourcePath(node, file.relativePath));
  if (!include && !paths.length) return [`bird -p -c '${active}.candidate'`];
  return [
    `check_dir=$(mktemp -d '${directory}/.birdbox-check.XXXXXX')`,
    `trap 'rm -rf "$check_dir"; release_bird_lock' 0`,
    "trap 'exit 1' 1 2 15",
    ...(paths.length ? [
      `awk -v targets='${paths.join(" ")}' '${ACTIVE_BIRD_INCLUDE_AWK}' '${active}.candidate' > "$check_dir/generated.conf" || { echo '候选配置缺少活动资源 Include' >&2; exit 1; }`,
    ] : [`cp '${active}.candidate' "$check_dir/generated.conf"`]),
    ...(include ? [
      `awk -v target='${active}' -v replacement="$check_dir/generated.conf" '${ACTIVE_BIRD_INCLUDE_AWK}' '${node.mainConfigPath}' > "$check_dir/main.conf" || { echo 'BIRD 主配置缺少活动 Include：${active}' >&2; exit 1; }`,
      `cd '${path.posix.dirname(node.mainConfigPath)}' && bird -p -c "$check_dir/main.conf"`,
    ] : ['bird -p -c "$check_dir/generated.conf"']),
  ];
}

interface DeploymentTaskOptions {
  signal?: AbortSignal;
  deploymentId?: string;
  offlineRepair?: boolean;
}

function deploymentInput(nodeInput: unknown, bundleInput: string | NodeConfigBundle, options: DeploymentTaskOptions, switching = false) {
  const node = deploymentNode(nodeInput);
  const bundle = configBundle(bundleInput);
  if (options.offlineRepair) {
    assertValidation(node.deploymentMode === "include" && !bundle.removedResources?.length && !!bundle.main,
      "离线修复仅支持单个 Include 实例的当前受管文件");
    assertValidation(!switching || !!options.deploymentId, "离线修复切换或恢复时必须提供部署 ID");
  }
  return { node, bundle };
}

function executeBirdConfigTask(
  node: ManagedNode,
  method: "bird.stage" | "bird.apply" | "bird.rollback",
  bundle: NodeConfigBundle,
  options: DeploymentTaskOptions,
): Promise<NodeCommandResult> {
  options.signal?.throwIfAborted();
  // Legacy Agents only ran a parser over a standalone file. They could not
  // prove that the daemon reloaded it. Do not report a successful deployment.
  if (node.deploymentMode !== "include") return Promise.resolve({
    ok: false, stdout: "", code: method === "bird.apply" ? "APPLY_NOT_STARTED" : "AGENT_INCLUDE_REQUIRED",
    stderr: "旧 Agent 整文件模式无法确认运行实例已加载配置。请核对旧实例，按节点运维文档迁移到 Include",
  });
  return executeNodeRpc(node, options.offlineRepair ? "bird.repair" : method, {
    ...(options.offlineRepair && { phase: method.slice(5) }),
    deploymentMode: node.deploymentMode,
    mainConfigPath: node.mainConfigPath,
    generatedConfigPath: node.generatedConfigPath,
    socketPath: node.socketPath,
    baseDirectory: path.posix.dirname(node.generatedConfigPath),
    config: bundle.main,
    resources: bundle.resources,
    removedResources: bundle.removedResources ?? [],
    ...(options.deploymentId && { deploymentId: options.deploymentId }),
  }, 60_000, options.signal);
}

function deviceCheck(node: ManagedNode, signal?: AbortSignal) {
  return executeNodeCommand(node, [
    "set -eu",
    `test -r '${node.mainConfigPath}'`,
    activeDeviceCheckCommand(node.mainConfigPath),
    `[ ! -e '${node.generatedConfigPath}' ] || test -r '${node.generatedConfigPath}'`,
  ].join("\n"), { timeout: 12_000, signal });
}

export async function stageAndValidate(nodeInput: unknown, bundleInput: string | NodeConfigBundle, options: DeploymentTaskOptions = {}): Promise<NodeCommandResult> {
  options.signal?.throwIfAborted();
  const { node, bundle } = deploymentInput(nodeInput, bundleInput, options);
  if (node.transport === "agent") return executeBirdConfigTask(node, "bird.stage", bundle, options);
  const blocked = rejectMismatchedInstance(node, "stage");
  if (blocked) return blocked;
  const include = node.deploymentMode === "include";
  const active = activeConfigPath(node);
  const directory = path.posix.dirname(active);
  if (include) {
    const check = await deviceCheck(node, options.signal);
    if (!check.ok) return check;
  }
  const tags = options.deploymentId ? deploymentIdentity(node, bundle, options.deploymentId) : undefined;
  const staged = await stageResourceFiles(node, bundle, directory, !!options.offlineRepair, tags, options.signal);
  if (!staged.ok) return staged;
  const command = [
    "set -eu", "umask 0077",
    ...(!include ? [legacyDirectory(directory)] : []),
    stageGuard(active, tags),
    ...(options.offlineRepair ? [stoppedBirdCommand(node)] : tags ? [stableBirdCommand(node)] : []),
    ...(!include ? [legacyIncludeGuard(active)] : []),
    ...(include ? [
      ...(!options.offlineRepair ? [`test -S '${node.socketPath}'`] : []),
      `test -w '${directory}'`,
      REMOTE_FILE_GID_HELPER,
      options.offlineRepair ? "bird_group=$(id -g bird)" : `bird_group=$(file_gid '${node.socketPath}')`,
      'test -n "$bird_group" && test "$bird_group" != 0 || exit 1',
      ...stageVersion(active, bundle.main, false),
    ] : [
      `test ! -d '${active}.candidate' || exit 1`,
      `tmp=$(mktemp '${active}.XXXXXX')`,
      `trap 'rm -f "$tmp"; release_bird_lock' 0`,
      "trap 'exit 1' 1 2 15",
      'cat > "$tmp"',
      'if [ "$(id -u)" -eq 0 ]; then chown bird:bird "$tmp"; fi',
      'chmod 0640 "$tmp"',
      `mv -f "$tmp" '${active}.candidate'`,
      "trap 'release_bird_lock' 0",
    ]),
    ...checkStagedFiles(node, active, bundle),
    ...(tags ? [markDeploymentStaged(tags)] : []),
  ].join("\n");
  const result = await executeNodeCommand(node, command, { timeout: 15_000, input: bundle.main, signal: options.signal });
  options.signal?.throwIfAborted();
  return result.ok && options.deploymentId ? { ...result, rollbackPrepared: true } : transactionResult(result);
}

export async function applyStagedConfig(nodeInput: unknown, bundleInput: string | NodeConfigBundle = "", options: DeploymentTaskOptions = {}): Promise<NodeCommandResult> {
  const { node, bundle } = deploymentInput(nodeInput, bundleInput, options, true);
  if (node.transport === "agent") return executeBirdConfigTask(node, "bird.apply", bundle, options);
  const blocked = rejectMismatchedInstance(node, "apply");
  if (blocked) return blocked;
  const command = birdFileTransaction(node, bundle, "apply", options.deploymentId, options.offlineRepair);
  const result = transactionResult(await executeNodeCommand(node, command, { timeout: 20_000 }));
  if (!result.ok && result.code !== "BIRD_TRANSACTION_BUSY" && result.stderr.split("\n").at(-1) === APPLY_NOT_STARTED) {
    return { ...result, code: "APPLY_NOT_STARTED", stderr: result.stderr.slice(0, -APPLY_NOT_STARTED.length).trim() };
  }
  return result;
}

export async function rollbackNode(nodeInput: unknown, bundleInput: string | NodeConfigBundle = "", options: DeploymentTaskOptions = {}): Promise<NodeCommandResult> {
  const { node, bundle } = deploymentInput(nodeInput, bundleInput, options, true);
  if (node.transport === "agent") return executeBirdConfigTask(node, "bird.rollback", bundle, options);
  const blocked = rejectMismatchedInstance(node, "rollback");
  if (blocked) return blocked;
  const command = birdFileTransaction(node, bundle, "rollback", options.deploymentId, options.offlineRepair);
  const result = transactionResult(await executeNodeCommand(node, command, { timeout: 20_000 }));
  return result.ok && result.stdout === APPLY_NOT_STARTED ? { ...result, stdout: "", code: "APPLY_NOT_STARTED" } : result;
}
