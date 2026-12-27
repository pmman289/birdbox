import type { BirdFileReport } from "../packages/contracts/src/bird-history.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { digest } from "./bird-deployment-lock.js";
import { includeChecks, validateManagedPaths } from "./bird-include.js";
import { activeConfigPath } from "./bird-normalize-common.js";
import { birdFailure } from "./bird-operation-output.js";
import { legacyInstanceMismatch } from "./bird-file-transaction.js";
import { configBundle, configResourcePath, type NodeConfigBundle } from "./config-bundle.js";
import { fail } from "./errors.js";
import { executeNodeCommand, executeNodeRpc } from "./node-executor.js";

export function instancePaths(node: ManagedNode) {
  if (node.deploymentMode === "include") validateManagedPaths(node);
  else {
    const mismatch = legacyInstanceMismatch(node);
    if (mismatch || node.transport === "agent") fail(409, mismatch ?? "Agent 需要 Include 节点", "BIRD_INSTANCE_MISMATCH");
  }
  return {
    socketPath: node.socketPath, mainConfigPath: node.mainConfigPath, generatedConfigPath: activeConfigPath(node),
  };
}

export interface BirdDiskGuard {
  stamp: string;
  expected: { name: string; sha256: string }[];
}

function inputFor(node: ManagedNode, expected: BirdDiskGuard["expected"]) {
  return expected.map(item => item.sha256 + " " +
    (item.name === "main" ? activeConfigPath(node) : configResourcePath(node, item.name)) + "\n").join("");
}

/** Never return file contents or an individual observed digest. For a
 * disruptive control, add an aggregate binding the current on-disk bytes. */
function legacyCompare(node: ManagedNode, bind: boolean) {
  const main = node.deploymentMode === "include" ? node.mainConfigPath : activeConfigPath(node);
  const check = node.deploymentMode === "include" ? `if (
  ${includeChecks(node).join("\n  ")}
); then echo included; else echo invalid; fi` : "echo legacy";
  return `set -eu
if command -v sha256sum >/dev/null 2>&1; then
  hash_input() { h=$(sha256sum) || return 1; printf '%s\\n' "\${h%% *}"; }
elif command -v openssl >/dev/null 2>&1; then
  hash_input() { h=$(openssl dgst -sha256) || return 1; printf '%s\\n' "\${h##* }"; }
else
  echo '缺少 sha256sum 或 openssl，无法核对受管文件' >&2
  exit 1
fi
proof=birdbox
while IFS=' ' read -r expected file; do
  if [ ! -e "$file" ]; then status=missing
  elif [ ! -f "$file" ] || [ ! -r "$file" ]; then status=unreadable
  elif line=$(hash_input < "$file" 2>/dev/null); then
    if [ "$line" = "$expected" ]; then status=match
    else status=different; proof="$proof|$line"; fi
  else status=unreadable; fi
  echo "$status"
  proof="$proof|$status"
done
${check}
${bind ? `test -f '${main}' || exit 1
main_digest=$(hash_input < '${main}') || exit 1
printf '%s' "$proof|$main_digest" | hash_input` : ""}`;
}

export async function compareManagedFiles(node: ManagedNode, source: NodeConfigBundle, revision: number, signal?: AbortSignal): Promise<BirdFileReport> {
  return (await inspectDisk(node, source, revision, false, signal)).report;
}

export function guardDisk(node: ManagedNode, guard: BirdDiskGuard) {
  if (!/^[a-f0-9]{64}$/.test(guard.stamp)) fail(409, "缺少有效的磁盘核对信息", "BIRD_FILE_REPLY_INVALID");
  return {
    input: inputFor(node, guard.expected),
    command: `observed=$(
${legacyCompare(node, true)}
) || { echo '设备文件无法核对，请重新预检' >&2; exit 1; }
test "$(printf '%s\\n' "$observed" | tail -n 1)" = '${guard.stamp}' || { echo '设备文件已变化，请重新预检' >&2; exit 1; }`,
  };
}

export async function inspectDisk(node: ManagedNode, source: NodeConfigBundle, revision: number, bind: boolean, signal?: AbortSignal) {
  const paths = instancePaths(node);
  const bundle = configBundle(source);
  const inventory = [
    { name: "main", path: activeConfigPath(node), sha256: digest(bundle.main) },
    ...bundle.resources.map(file => ({
      name: file.relativePath, path: configResourcePath(node, file.relativePath), sha256: digest(file.content),
    })),
  ];
  if (inventory.length > 4096) fail(413, "待核对的受管文件超过 4096 个");
  const expected = inventory.map(({ name, sha256 }) => ({ name, sha256 }));
  const result = node.transport === "agent"
    ? await executeNodeRpc(node, "bird.compare", {
      ...paths, expected, ...(bind && { bind: true }),
    }, 35_000, signal)
    : await executeNodeCommand(node, legacyCompare(node, bind), {
      input: inputFor(node, expected), timeout: 35_000, signal,
    });
  signal?.throwIfAborted();
  if (!result.ok) birdFailure(result, "无法核对节点文件");
  const lines = result.stdout.split(/\r?\n/);
  const stamp = bind ? lines.pop() : undefined;
  if (bind && (!stamp || !/^[a-f0-9]{64}$/.test(stamp))) fail(502, "无法核对设备文件版本", "BIRD_FILE_REPLY_INVALID");
  const include = lines.pop();
  if (lines.length !== inventory.length || (include !== "included" && include !== "invalid" && include !== "legacy")
    || ((include === "legacy") !== (node.deploymentMode === "legacy"))) {
    fail(502, "文件核对结果不完整", "BIRD_FILE_REPLY_INVALID");
  }
  const files: BirdFileReport["files"] = inventory.map(({ name, path }, i) => {
    const status = lines[i];
    if (status !== "match" && status !== "different" && status !== "unreadable" && status !== "missing") {
      fail(502, "无法识别文件核对结果", "BIRD_FILE_REPLY_INVALID");
    }
    return { name, path, status };
  });
  if (bind && files.some(file => file.status === "unreadable")) {
    fail(409, "有受管文件不可读，请核对权限后再重载", "BIRD_FILE_UNREADABLE");
  }
  const report: BirdFileReport = {
    nodeId: node.id, inventoryRevision: revision, checkedAt: new Date().toISOString(), include, files,
    matched: include !== "invalid" && files.every(file => file.status === "match"),
  };
  return { report, guard: stamp ? { stamp, expected } : undefined };
}
