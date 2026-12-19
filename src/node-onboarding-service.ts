import { SshTargets } from "./ssh-targets.js";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertInventoryRevision } from "./preview-cache.js";
import { assertPreviewRevision } from "./config-preflight.js";
import type { WithDeploymentLock } from "./deployment-coordinator.js";
import { agentSetupScript, ensureAgentControllerUrl } from "./agent-setup-script.js";
import { sshSetupScript } from "./ssh-setup-script.js";
import { validateManagedPaths } from "./bird-include.js";
import { ExpiringCache } from "./expiring-cache.js";

import type { ChangeEvent, NodeOnboardingRpkiRequirement, NodeRuntime } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import {
  checkIncludeNodeAccess,
  inspectNode,
  normalizeNode,
  validateInventory,
} from "./bird.js";
import type { DeploymentService } from "./deployment-service.js";
import { forgetNode, removeNode } from "./node-removal.js";
import { fail, record, type PublicError } from "./errors.js";
import {
  configBundleForNode,
  findNode,
} from "./inventory-domain.js";
import type { InventoryStore } from "./store.js";
import type { AgentBroker } from "./agent-broker.js";
import { logger } from "./logger.js";

type ManagedSshNode = ManagedNode & {
  transport: "ssh";
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshIdentity: "managed";
  deploymentMode: "include";
};
type ManagedAgentNode = ManagedNode & { transport: "agent" };

interface NodeOnboardingServiceOptions {
  store: InventoryStore;
  deploymentService: DeploymentService;
  withDeploymentLock: WithDeploymentLock;
  controllerPublicKey(): string;
  makeId(prefix: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
  agentBroker?: AgentBroker;
  agentControllerUrl?: string;
}

interface ScriptDelivery {
  nodeId: string;
  agentToken?: string;
  script: string;
  downloads: number;
}

interface AgentPreview {
  node: ManagedAgentNode;
  revision: number;
  isCurrent(): boolean;
}

const SCRIPT_DELIVERY_TTL_MS = 15 * 60 * 1000;
const SCRIPT_DELIVERY_MAX_DOWNLOADS = 3;

function normalizeSshNode(inputValue: unknown): ManagedNode {
  const input = record(inputValue, "节点参数不能为空");
  if (input.transport !== "ssh") fail(400, "Birdbox 仅支持 SSH 管理节点");
  return normalizeNode(input);
}

function normalizeAgentNode(inputValue: unknown, id = "node_onboarding"): ManagedAgentNode {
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
  validateManagedPaths(node);
  return node as ManagedAgentNode;
}

function normalizeOnboardingNode(inputValue: unknown, id = "node_onboarding"): ManagedSshNode | ManagedAgentNode {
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
  const requirement = requirements.find((item) => detail.includes(item.path));
  if (!requirement) return detail;
  return `全节点 RPKI 资源“${requirement.resourceLabel}”要求新节点提供 ${requirement.family.toUpperCase()} ROA 文件：${requirement.path}。请先在目标节点部署并持续更新该文件；若此资源不适用于新节点，请将其作用域改为指定节点。BIRD 原始错误：${detail}`;
}

async function inspectOnboardingNode(node: ManagedSshNode | ManagedAgentNode, signal?: AbortSignal): Promise<NodeRuntime> {
  signal?.throwIfAborted();
  if (node.deploymentMode === "include") await checkOnboardingAccess(node, signal);
  const runtime = await inspectNode(node, 20_000, signal);
  signal?.throwIfAborted();
  if (!runtime.reachable || !runtime.bird2) fail(422, runtime.error || "目标节点未运行受支持的 BIRD 2");
  return runtime;
}

async function checkOnboardingAccess(node: ManagedNode, signal?: AbortSignal): Promise<void> {
  const access = await checkIncludeNodeAccess(node, signal);
  signal?.throwIfAborted();
  if (!access.ok) {
    const detail = access.stderr || access.stdout || "节点接入条件检查失败";
    if (node.transport === "ssh" && /\/bin\/sh:\s*Permission denied/i.test(detail)) {
      fail(
        422,
        `SSH 公钥认证成功，但用户 ${node.sshUser} 无法执行登录 Shell /bin/sh。请在目标节点检查 getent passwd ${node.sshUser} 和 namei -l /bin/sh；Shell 文件及 /bin、/usr、/usr/bin 等父目录必须允许该用户进入。原始错误：${detail}`,
      );
    }
    fail(422, detail);
  }
}

export class NodeOnboardingService {
  readonly #options: NodeOnboardingServiceOptions;
  readonly #scriptDeliveries = new ExpiringCache<ScriptDelivery>(256, SCRIPT_DELIVERY_TTL_MS);
  readonly #agentPreviews = new ExpiringCache<AgentPreview>(200, 5 * 60_000);

  constructor(options: NodeOnboardingServiceOptions) {
    this.#options = options;
  }

  #publishScript(nodeId: string, script: string, agentToken?: string): string {
    const token = randomBytes(24).toString("base64url");
    this.#scriptDeliveries.set(token, { nodeId, agentToken, script, downloads: 0 });
    const baseUrl = (this.#options.agentControllerUrl ?? "http://127.0.0.1:3000").replace(/\/$/, "");
    return `${baseUrl}/api/nodes/setup-script/${token}`;
  }

  async getSetupScript(deliveryToken: string): Promise<string> {
    const delivery = this.#scriptDeliveries.get(deliveryToken);
    if (!delivery || (delivery.agentToken && !this.#options.agentBroker?.authenticate(delivery.nodeId, delivery.agentToken))) {
      this.#scriptDeliveries.delete(deliveryToken);
      fail(404, "准备脚本不存在或已过期");
    }
    delivery.downloads += 1;
    if (delivery.downloads >= SCRIPT_DELIVERY_MAX_DOWNLOADS) this.#scriptDeliveries.delete(deliveryToken);
    return delivery.script;
  }

  async #agentScript(node: ManagedAgentNode, inventory: Inventory, preserveExisting: boolean) {
    const { agentBroker, agentControllerUrl = "http://127.0.0.1:3000" } = this.#options;
    if (!agentBroker) fail(503, "Agent 通信服务尚未初始化");
    ensureAgentControllerUrl(agentControllerUrl);
    const rpkiRequirements = globalRpkiFileRequirements(inventory);
    const token = await agentBroker.issueToken(node.id, { preserveExisting });
    const script = agentSetupScript(node, agentControllerUrl, token, rpkiRequirements);
    const setupScriptUrl = this.#publishScript(node.id, script.script, token);
    logger.info("节点 Agent 准备脚本已生成", { nodeId: node.id });
    return { status: 200, payload: { ...script, setupScriptUrl, publicKey: "", agentToken: token, nodeId: node.id, rpkiRequirements } };
  }

  async createSetupScript(body: Record<string, unknown>, { preserveCredential = false }: { preserveCredential?: boolean } = {}) {
    const setupId = (body.transport === "agent" || body.transport === undefined)
      ? (typeof body.id === "string" && body.id ? body.id : this.#options.makeId("node"))
      : undefined;
    const node = normalizeOnboardingNode(body, setupId ?? (typeof body.id === "string" ? body.id : "node_onboarding"));
    logger.info("开始生成节点准备脚本", { nodeId: node.id, transport: node.transport });
    if (node.transport === "agent") {
      return this.#options.deploymentService.runWithNodeLocks([node.id], async () => {
        const inventory = await this.#options.store.read();
        const existing = inventory.nodes.find(item => item.id === node.id);
        if (existing?.transport === "agent" && body.rotateCredential !== true && !preserveCredential) {
          fail(409, `节点 ${existing.name} 已存在，重新生成准备脚本会使当前 Agent 凭据失效。如确需重装，请明确选择重置 Agent 凭据`, "AGENT_CREDENTIAL_EXISTS");
        }
        return this.#agentScript(node, inventory, preserveCredential);
      });
    }
    const saved = await this.#options.store.read();
    new SshTargets(saved).check(node);
    const rpkiRequirements = globalRpkiFileRequirements(saved);
    const script = sshSetupScript(node, this.#options.controllerPublicKey(), rpkiRequirements);
    const payload = {
      status: 200,
      payload: {
        ...script,
        setupScriptUrl: this.#publishScript(node.id, script.script),
        publicKey: this.#options.controllerPublicKey(),
        rpkiRequirements,
      },
    };
    logger.info("节点 SSH 准备脚本已生成", { nodeId: node.id });
    return payload;
  }

  async createReinstallScript(nodeId: string) {
    return this.#options.withDeploymentLock(async () => {
      const inventory = await this.#options.store.read();
      const node = findNode(inventory, nodeId);
      if (node.transport !== "agent" && node.transport !== "ssh") fail(409, "本地节点无需重新安装接入服务");
      if (node.transport === "ssh" && (node.deploymentMode !== "include" || node.sshIdentity !== "managed")) {
        fail(409, "此旧 SSH 节点不使用托管密钥和 Include 部署，请使用“升级为 Agent 管理”恢复接入");
      }
      // Use only the saved identity and paths; generating a script never edits
      // inventory or deploys routing configuration to the old or new host.
      const result = await this.createSetupScript({ ...node }, { preserveCredential: true });
      this.#options.addEvent("info", `已生成节点 ${node.name} 的重新安装脚本`, node.id);
      return result;
    }, { allowPendingJournal: true });
  }

  async createAgentUpgradeScript(nodeId: string) {
    return this.#options.deploymentService.runWithNodeLocks([nodeId], async () => {
      const inventory = await this.#options.store.read();
      const node = findNode(inventory, nodeId);
      if (node.transport !== "ssh") fail(409, "只有旧 SSH 节点可以生成 Agent 升级脚本");
      return this.#agentScript(normalizeAgentNode({ ...node, transport: "agent" }, node.id), inventory, false);
    });
  }

  async promoteToAgent(nodeId: string) {
    const { store, agentBroker, deploymentService, withDeploymentLock } = this.#options;
    if (!agentBroker) fail(503, "Agent 通信服务尚未初始化");
    return withDeploymentLock(async () => {
      const current = await store.read();
      const previous = findNode(current, nodeId);
      if (previous.transport === "agent") return { status: 200, payload: { node: previous, inventory: current, deployment: { applied: false, nodeIds: [], nodes: [], sessions: [] }, events: this.#options.getEvents() } };
      if (previous.transport !== "ssh") fail(409, "只有 SSH 节点可以切换到 Agent");
      if (!agentBroker.status(nodeId)?.connected) fail(409, "Agent 尚未注册，不能切换管理方式");
      const candidate = normalizeAgentNode({ ...previous, transport: "agent", deploymentMode: "include" }, nodeId);
      const inventory = validateInventory({ ...current, nodes: current.nodes.map(node => node.id === nodeId ? candidate : node) });
      const { state, deployment } = await deploymentService.applyPrepared(current, inventory, [nodeId]);
      this.#options.addEvent("success", `受管节点 ${candidate.name} 已切换为 Agent`, nodeId);
      logger.info("节点已切换为 Agent", { nodeId });
      return { status: 200, payload: { node: candidate, inventory: state, deployment, events: this.#options.getEvents() } };
    });
  }

  async test(body: Record<string, unknown>, signal?: AbortSignal) {
    const id = typeof body.id === "string" ? body.id : body.transport === "ssh" ? this.#options.makeId("node") : undefined;
    const node = normalizeOnboardingNode(body, id);
    logger.info("开始检查节点接入条件", { nodeId: node.id, transport: node.transport });
    const registration = node.transport === "agent" ? this.#options.agentBroker?.currentRegistration(node.id) : null;
    if (node.transport === "agent" && !registration) fail(422, "Agent 尚未连接主控，请先执行 Agent 安装脚本并等待注册");
    const { store, deploymentService } = this.#options;
    const current = await store.read();
    const targets = new SshTargets(current);
    targets.check(node);
    const candidate = structuredClone(current);
    const existingIndex = candidate.nodes.findIndex(item => item.id === node.id);
    if (existingIndex >= 0) candidate.nodes[existingIndex] = node;
    else candidate.nodes.push(node);
    const inventory = validateInventory(candidate);
    const revision = store.revisionOf(current);
    const runtime = await inspectOnboardingNode(node, signal);
    const validation = await deploymentService.preflight(node, configBundleForNode(inventory, node), signal, targets);
    await assertPreviewRevision(store, revision, signal);
    if (!validation.ok) {
      const detail = validation.stderr || validation.stdout || "系统主配置预检失败";
      fail(422, onboardingValidationError(globalRpkiFileRequirements(current), detail));
    }
    if (registration && !registration.isCurrent()) fail(409, "Agent 已重新注册，请重新测试连接", "AGENT_REGISTRATION_CHANGED");
    let onboardingPreviewId: string | undefined;
    if (node.transport === "agent" && registration && existingIndex < 0 && revision !== null) {
      onboardingPreviewId = randomBytes(24).toString("base64url");
      this.#agentPreviews.set(onboardingPreviewId, { node, revision, isCurrent: registration.isCurrent });
    }
    logger.info("节点接入条件检查通过", { nodeId: node.id, transport: node.transport });
    return {
      status: 200,
      payload: {
        ok: true,
        onboardingPreviewId,
        node: { name: node.name, sshHost: node.sshHost, sshPort: node.sshPort, sshUser: node.sshUser },
        runtime: { version: runtime.version, bird2: runtime.bird2 },
      },
    };
  }

  /** Only callers returning a new Agent's connection test opt into applying
   * inherited resources. Existing inventory-only automation stays compatible. */
  async #createTestedAgent(node: ManagedAgentNode, previewId: unknown) {
    const { store, deploymentService, agentBroker, withDeploymentLock } = this.#options;
    return withDeploymentLock(async () => {
      const preview = typeof previewId === "string" ? this.#agentPreviews.get(previewId) : undefined;
      const current = await store.read();
      if (!preview || !isDeepStrictEqual(node, preview.node) || preview.revision !== store.revisionOf(current)
          || !preview.isCurrent() || !agentBroker?.status(node.id)?.connected) {
        fail(409, "连接测试已过期，或节点、Agent 注册、库存已变化，请重新测试连接", "ONBOARDING_PREVIEW_STALE");
      }
      const candidate = validateInventory({ ...current, nodes: [...current.nodes, node] });
      const { state, deployment } = await deploymentService.applyPrepared(current, candidate, [node.id], { onlyChanges: true });
      this.#agentPreviews.delete(String(previewId));
      this.#options.addEvent("success", `已添加 Agent 受管节点 ${node.name}`, node.id);
      return { status: 201, payload: { node, inventory: state, deployment, events: this.#options.getEvents() } };
    });
  }

  async create(body: Record<string, unknown>) {
    const requestedId = (body.transport ?? "agent") === "agent" && typeof body.id === "string" ? body.id : this.#options.makeId("node");
    const node = normalizeOnboardingNode(body, requestedId);
    logger.info("开始添加受管节点", { nodeId: node.id, transport: node.transport });
    if (node.transport === "agent") {
      const broker = this.#options.agentBroker;
      if (!broker) fail(503, "Agent 通信服务尚未初始化");
      if (body.onboardingPreviewId !== undefined) return this.#createTestedAgent(node, body.onboardingPreviewId);
      const { state, agentToken } = await this.#options.withDeploymentLock(() =>
        this.#options.deploymentService.runWithNodeLocks([node.id], async () => {
          const current = await this.#options.store.read();
          if (current.nodes.some(item => item.id === node.id)) fail(409, "受管节点 ID 已存在");
          const candidate = { ...current, nodes: [...current.nodes, node] };
          return broker.provisionNode(node.id, (...changes) => this.#options.store.replace(current, candidate, ...changes));
        }));
      this.#options.addEvent("success", `已添加 Agent 受管节点 ${node.name}，等待 Agent 注册`, node.id);
      logger.info("Agent 受管节点已添加", { nodeId: node.id });
      return { status: 201, payload: { node, agentToken, inventory: state, deployment: { applied: false, nodeIds: [], nodes: [], sessions: [] }, events: this.#options.getEvents() } };
    }
    // Connectivity checks have no inventory side effects. The deployment will
    // render and validate again under its own node lock before switching.
    new SshTargets(await this.#options.store.read()).check(node);
    await inspectOnboardingNode(node);
    const { state, deployment } = await this.#options.deploymentService.mutateAndApply((draft) => {
      draft.nodes.push(node);
      return node;
    }, () => [node.id]);
    this.#options.addEvent("success", `已添加受管节点 ${node.name}`, node.id);
    logger.info("受管节点已添加", { nodeId: node.id, transport: node.transport });
    return {
      status: 201,
      payload: { node, inventory: state, deployment, events: this.#options.getEvents() },
    };
  }

  async decommission(
    nodeId: string,
    force = false,
    body: Record<string, unknown> = {},
  ): Promise<{ state: Inventory; node: ManagedNode; forced: boolean }> {
    const { store, deploymentService } = this.#options;
    return this.#options.withDeploymentLock(async () => {
      const current = await store.read();
      assertInventoryRevision(body, store.revisionOf(current), "节点");
      const node = findNode(current, nodeId);
      // An empty target list skips all remote work. The removed ID is still
      // locked and journaled until the credential revocation is durable.
      const inventory = force ? forgetNode(current, node) : removeNode(current, node);
      let committed = false;
      let state: Inventory;
      try {
        ({ state } = await deploymentService.applyPrepared(current, inventory, force ? [] : [nodeId], { applyFailureStatus: 500 }));
        committed = true;
      } catch (error) {
        committed = (error as PublicError | null)?.deployment?.applied === true;
        throw error;
      } finally {
        if (committed) {
          this.#scriptDeliveries.deleteWhere(delivery => delivery.nodeId === nodeId);
          this.#agentPreviews.deleteWhere(preview => preview.node.id === nodeId);
        }
      }
      if (force) logger.warn("受管节点已强制删除", { nodeId });
      else logger.info("受管节点已删除", { nodeId });
      return { state, node, forced: force };
    }, { waitForActive: true, waitForNode: nodeId });
  }
}
