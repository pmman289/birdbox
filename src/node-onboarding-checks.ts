import type { NodeOnboardingRpkiRequirement, NodeRuntime } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { checkIncludeNodeAccess, inspectNode, normalizeNode } from "./bird.js";
import { activeConfigPath, normalizeAbsolutePath, RUNTIME } from "./bird-normalize-common.js";
import { incompatibleBirdDaemon } from "./bird-runtime-inspection.js";
import { validateManagedPaths } from "./bird-include.js";
import { fail, record } from "./errors.js";
import { redactDiagnostic } from "./secret-redaction.js";

export type ManagedSshNode = ManagedNode & {
  transport: "ssh";
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshIdentity: "managed";
  deploymentMode: "include";
};
export type ManagedAgentNode = ManagedNode & { transport: "agent"; deploymentMode: "include" };

function normalizeSshNode(inputValue: unknown): ManagedNode {
  const input = record(inputValue, "节点参数不能为空");
  if (input.transport !== "ssh") fail(400, "Birdbox 仅支持 SSH 管理节点");
  return normalizeNode(input);
}

export function normalizeAgentNode(inputValue: unknown, id = "node_onboarding"): ManagedAgentNode {
  const input = record(inputValue, "节点参数不能为空");
  if (input.transport !== undefined && input.transport !== "agent") fail(400, "节点不是 Agent 管理方式");
  const node = normalizeNode({
    ...input,
    id,
    transport: "agent",
    deploymentMode: input.deploymentMode ?? "include",
    sshHost: null,
    sshPort: null,
    sshUser: null,
    sshIdentity: "default",
  });
  if (node.deploymentMode !== "include") {
    fail(400, "Agent 接入只支持 Include。旧整文件节点请先按节点运维文档拆分主配置和受管片段", "AGENT_INCLUDE_REQUIRED");
  }
  validateManagedPaths(node);
  return node as ManagedAgentNode;
}

/** Legacy SSH operates on the controller's runtime path. Its saved system
 * mainConfigPath is unrelated and must never receive the whole managed file.
 * The operator splits that running configuration before installing Agent. */
export function agentUpgradeTarget(previous: ManagedNode): ManagedAgentNode {
  if (previous.transport !== "ssh") fail(409, "只有 SSH 节点可以切换到 Agent");
  if (previous.deploymentMode === "include") {
    return normalizeAgentNode({ ...previous, transport: "agent" }, previous.id);
  }
  const main = activeConfigPath(previous);
  const socket = normalizeAbsolutePath(RUNTIME.socketPath, "BIRD 控制套接字", "");
  if (previous.generatedConfigPath !== main || previous.socketPath !== socket) {
    fail(409, "旧 SSH 节点保存的路径或 Socket 与运行实例不符。请先核对旧实例，按节点运维文档迁移到独立 Include 节点", "LEGACY_INSTANCE_MISMATCH");
  }
  return normalizeAgentNode({
    ...previous, transport: "agent", deploymentMode: "include",
    mainConfigPath: main, generatedConfigPath: main + ".agent.conf", socketPath: socket,
  }, previous.id);
}

export function normalizeOnboardingNode(inputValue: unknown, id = "node_onboarding"): ManagedSshNode | ManagedAgentNode {
  const input = record(inputValue, "节点参数不能为空");
  if (input.transport === "agent" || input.transport === undefined) return normalizeAgentNode(input, id);
  const node = normalizeSshNode({
    ...input,
    id,
    // New onboarding defaults to Agent. Explicit SSH remains accepted only so
    // existing automation can finish migrating legacy nodes.
    transport: input.transport ?? "agent",
    deploymentMode: input.deploymentMode ?? "include",
    sshIdentity: input.sshIdentity ?? "managed",
  });
  if (node.deploymentMode !== "include" || node.sshIdentity !== "managed") {
    fail(400, "新节点必须使用 Include 模式和 Birdbox 托管 SSH 密钥");
  }
  if (node.sshUser === "root") fail(400, "新节点必须使用专用的非 root SSH 用户");
  if (!node.sshUser || !node.sshHost || node.sshPort === null || !/^[a-z_][a-z0-9_-]{0,31}$/.test(node.sshUser)) {
    fail(400, "新节点的 SSH 用户名必须使用可移植的小写 Linux 用户名");
  }
  validateManagedPaths(node);
  return node as ManagedSshNode;
}

export function globalRpkiFileRequirements(inventory: Inventory): NodeOnboardingRpkiRequirement[] {
  return inventory.rpki.flatMap((resource) => {
    if (!resource.enabled || resource.nodeIds !== null || resource.sourceType !== "file") return [];
    return [
      ...(resource.file4 === null ? [] : [{
        resourceId: resource.id,
        resourceLabel: resource.label,
        family: "ipv4" as const,
        path: resource.file4,
      }]),
      ...(resource.file6 === null ? [] : [{
        resourceId: resource.id,
        resourceLabel: resource.label,
        family: "ipv6" as const,
        path: resource.file6,
      }]),
    ];
  });
}

export function onboardingValidationError(
  requirements: readonly NodeOnboardingRpkiRequirement[],
  detail: string,
): string {
  detail = redactDiagnostic(detail);
  const requirement = requirements.filter(item => detail.includes(item.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!requirement) return detail;
  return `全节点 RPKI 资源“${requirement.resourceLabel}”要求新节点提供 ${requirement.family.toUpperCase()} ROA 文件：${requirement.path}。请先在目标节点部署并持续更新该文件；若此资源不适用于新节点，请将其作用域改为指定节点。BIRD 原始错误：${detail}`;
}

export async function inspectOnboardingNode(node: ManagedSshNode | ManagedAgentNode, signal?: AbortSignal): Promise<NodeRuntime> {
  signal?.throwIfAborted();
  if (node.deploymentMode === "include") await checkOnboardingAccess(node, signal);
  const runtime = await inspectNode(node, 20_000, signal);
  signal?.throwIfAborted();
  if (!runtime.reachable || !runtime.bird2) fail(422, redactDiagnostic(runtime.error || "目标节点未运行受支持的 BIRD 2"));
  return runtime;
}

async function checkOnboardingAccess(node: ManagedNode, signal?: AbortSignal): Promise<void> {
  const access = await checkIncludeNodeAccess(node, signal);
  signal?.throwIfAborted();
  if (access.ok && incompatibleBirdDaemon(access.stdout)) fail(422, "目标 Socket 未连接到受支持的 BIRD 2 实例");
  if (!access.ok) {
    const detail = redactDiagnostic(access.stderr || access.stdout || "节点接入条件检查失败");
    if (node.transport === "ssh" && /\/bin\/sh:\s*Permission denied/i.test(detail)) {
      fail(
        422,
        `SSH 公钥认证成功，但用户 ${node.sshUser} 无法执行登录 Shell /bin/sh。请在目标节点检查 getent passwd ${node.sshUser} 和 namei -l /bin/sh；Shell 文件及 /bin、/usr、/usr/bin 等父目录必须允许该用户进入。原始错误：${detail}`,
      );
    }
    fail(422, detail);
  }
}
