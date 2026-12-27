import { SshTargets } from "./ssh-targets.js";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertInventoryRevision } from "./preview-cache.js";
import { assertPreviewRevision } from "./config-preflight.js";
import type { WithDeploymentLock } from "./deployment-coordinator.js";
import { NodeSetupDelivery, sshMigrationTarget } from "./node-setup-delivery.js";
import {
  agentUpgradeTarget, globalRpkiFileRequirements, inspectOnboardingNode, normalizeOnboardingNode,
  onboardingValidationError, type ManagedAgentNode,
} from "./node-onboarding-checks.js";
import { ExpiringCache } from "./expiring-cache.js";

import type { ChangeEvent } from "../packages/contracts/src/api.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { validateInventory } from "./bird.js";
import type { DeploymentService } from "./deployment-service.js";
import { detachOspfMember, forgetNode, removeNode } from "./node-removal.js";
import { fail, type PublicError } from "./errors.js";
import {
  configBundleForNode,
  findNode,
} from "./inventory-domain.js";
import type { InventoryStore } from "./store.js";
import type { AgentBroker } from "./agent-broker.js";
import { logger } from "./logger.js";

export { globalRpkiFileRequirements, onboardingValidationError } from "./node-onboarding-checks.js";

/** A committed inventory may still have journal cleanup pending. Invalidate
 * superseded links and reviews even when that cleanup returns an error. */
async function onCommitted<T>(change: () => Promise<T>, invalidate: () => void): Promise<T> {
  let result: T;
  try {
    result = await change();
  } catch (error) {
    // Losing both the commit reply and its readback leaves deletion or
    // promotion possible. An operator can issue a new ticket after recovery.
    const failure = error as PublicError | null;
    if (failure?.deployment?.applied || failure?.code === "COMMIT_OUTCOME_UNKNOWN") invalidate();
    throw error;
  }
  invalidate();
  return result;
}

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

interface AgentPreview {
  node: ManagedAgentNode;
  revision: number;
  isCurrent(): boolean;
}

export class NodeOnboardingService {
  readonly #options: NodeOnboardingServiceOptions;
  readonly #deliveries: NodeSetupDelivery;
  readonly #agentPreviews = new ExpiringCache<AgentPreview>(200, 5 * 60_000);

  constructor(options: NodeOnboardingServiceOptions) {
    this.#options = options;
    this.#deliveries = new NodeSetupDelivery(options);
  }

  async getSetupScript(deliveryToken: string): Promise<string> {
    return this.#deliveries.take(deliveryToken);
  }

  async #agentScript(node: ManagedAgentNode, inventory: Inventory, preserveExisting: boolean) {
    const result = await this.#deliveries.agent(node, inventory, preserveExisting);
    if (!preserveExisting) this.#agentPreviews.deleteWhere(preview => preview.node.id === node.id);
    return result;
  }

  async createSetupScript(body: Record<string, unknown>) {
    const setupId = (body.transport === "agent" || body.transport === undefined)
      ? (typeof body.id === "string" && body.id ? body.id : this.#options.makeId("node"))
      : undefined;
    const node = normalizeOnboardingNode(body, setupId ?? (typeof body.id === "string" ? body.id : "node_onboarding"));
    logger.info("开始生成节点准备脚本", { nodeId: node.id, transport: node.transport });
    if (node.transport === "agent") {
      return this.#options.deploymentService.runWithNodeLocks([node.id], async () => {
        const inventory = await this.#options.store.read();
        const existing = inventory.nodes.find(item => item.id === node.id);
        if (body.rotateCredential === true && body.inventoryRevision !== undefined) {
          assertInventoryRevision(body, this.#options.store.revisionOf(inventory), "节点");
          if (existing?.transport !== "agent") fail(409, "原 Agent 节点已变化，请刷新列表", "STATE_CONFLICT");
        }
        if (existing?.transport === "local") fail(409, "本地节点不能申请 Agent 凭据");
        if (existing?.deploymentMode === "legacy") {
          fail(409, existing.transport === "ssh"
            ? "请使用旧 SSH 节点的升级入口，并先按节点运维文档拆分整文件配置"
            : "旧 Agent 使用整文件配置，请先按节点运维文档迁移到 Include", "AGENT_INCLUDE_REQUIRED");
        }
        if (existing?.transport === "agent" && body.rotateCredential !== true) {
          fail(409, `节点 ${existing.name} 已存在，重新生成准备脚本会使当前 Agent 凭据失效。如确需重装，请明确选择重置 Agent 凭据`, "AGENT_CREDENTIAL_EXISTS");
        }
        return this.#agentScript(node, inventory, false);
      });
    }
    return this.#deliveries.ssh(node, await this.#options.store.read());
  }

  async createReinstallScript(nodeId: string, body: Record<string, unknown> = {}) {
    return this.#options.withDeploymentLock(async () => {
      const inventory = await this.#options.store.read();
      if (body.inventoryRevision !== undefined) assertInventoryRevision(body, this.#options.store.revisionOf(inventory), "重装脚本");
      const node = findNode(inventory, nodeId);
      if (node.transport !== "agent" && node.transport !== "ssh") fail(409, "本地节点无需重新安装接入服务");
      if (node.transport === "ssh" && (node.deploymentMode !== "include" || node.sshIdentity !== "managed")) {
        fail(409, "此旧 SSH 节点不使用托管密钥和 Include 部署，请使用“升级为 Agent 管理”恢复接入");
      }
      // Use only the saved identity and paths; generating a script never edits
      // inventory or deploys routing configuration to the old or new host.
      const saved = normalizeOnboardingNode(node, node.id);
      const result = saved.transport === "agent"
        ? await this.#options.deploymentService.runWithNodeLocks([node.id], () => this.#agentScript(saved, inventory, true))
        : this.#deliveries.ssh(saved, inventory);
      this.#options.addEvent("info", `已生成节点 ${node.name} 的重新安装脚本`, node.id);
      return result;
    }, { allowPendingJournal: true });
  }

  async createAgentUpgradeScript(nodeId: string, body: Record<string, unknown> = {}) {
    return this.#options.deploymentService.runWithNodeLocks([nodeId], async () => {
      const inventory = await this.#options.store.read();
      if (body.inventoryRevision !== undefined) assertInventoryRevision(body, this.#options.store.revisionOf(inventory), "升级脚本");
      const node = findNode(inventory, nodeId);
      if (node.transport !== "ssh") fail(409, "只有旧 SSH 节点可以生成 Agent 升级脚本");
      const candidate = agentUpgradeTarget(node);
      this.#checkUpgradePaths(inventory, node, candidate);
      return this.#agentScript(candidate, inventory, false);
    });
  }

  #checkUpgradePaths(inventory: Inventory, previous: ManagedNode, candidate: ManagedAgentNode) {
    const targets = new SshTargets(inventory);
    targets.check(previous);
    targets.check({
      ...previous, deploymentMode: "include", mainConfigPath: candidate.mainConfigPath,
      generatedConfigPath: candidate.generatedConfigPath, socketPath: candidate.socketPath,
    });
  }

  #receipt(inventory: Inventory) {
    return { inventory, inventoryRevision: this.#options.store.revisionOf(inventory), events: this.#options.getEvents() };
  }

  async promoteToAgent(nodeId: string, body: Record<string, unknown> = {}) {
    const { store, agentBroker, deploymentService, withDeploymentLock } = this.#options;
    if (!agentBroker) fail(503, "Agent 通信服务尚未初始化");
    return withDeploymentLock(async () => {
      const current = await store.read();
      // A different writer can change the SSH endpoint or include paths
      // between opening the dialog and acquiring the deployment lock.
      assertInventoryRevision(body, store.revisionOf(current), "切换 Agent");
      const previous = findNode(current, nodeId);
      if (previous.transport === "agent") return { status: 200, payload: { node: previous, ...this.#receipt(current), deployment: { applied: false, nodeIds: [], nodes: [], sessions: [] } } };
      if (previous.transport !== "ssh") fail(409, "只有 SSH 节点可以切换到 Agent");
      const candidate = agentUpgradeTarget(previous);
      this.#checkUpgradePaths(current, previous, candidate);
      const registration = agentBroker.currentRegistration(nodeId, sshMigrationTarget(previous, candidate));
      if (!registration) fail(409, "Agent 尚未注册，不能切换管理方式");
      const inventory = validateInventory({ ...current, nodes: current.nodes.map(node => node.id === nodeId ? candidate : node) });
      const { state, deployment } = await onCommitted(
        () => deploymentService.applyPrepared(current, inventory, [nodeId], {
          async checkNode() {
            await inspectOnboardingNode(candidate);
            if (!registration.isCurrent()) fail(409, "Agent 已重新注册，请重新检查连接", "AGENT_REGISTRATION_CHANGED");
          },
          requireRollbackMarker: previous.deploymentMode === "legacy",
        }),
        () => this.#deliveries.evict(nodeId, "ssh"),
      );
      this.#options.addEvent("success", `受管节点 ${candidate.name} 已切换为 Agent`, nodeId);
      logger.info("节点已切换为 Agent", { nodeId });
      return { status: 200, payload: { node: candidate, ...this.#receipt(state), deployment } };
    });
  }

  async test(body: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const id = typeof body.id === "string" ? body.id : body.transport === "ssh" ? this.#options.makeId("node") : undefined;
    const node = normalizeOnboardingNode(body, id);
    logger.info("开始检查节点接入条件", { nodeId: node.id, transport: node.transport });
    const registration = node.transport === "agent" ? this.#options.agentBroker?.currentRegistration(node.id) : null;
    if (node.transport === "agent" && !registration) fail(422, "Agent 尚未连接主控，请先执行 Agent 安装脚本并等待注册");
    const { store, deploymentService } = this.#options;
    const current = await store.read();
    signal?.throwIfAborted();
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
      const current = await store.read();
      const assertReady = () => {
        const preview = typeof previewId === "string" ? this.#agentPreviews.get(previewId) : undefined;
        if (!preview || !isDeepStrictEqual(node, preview.node) || preview.revision !== store.revisionOf(current)
            || !preview.isCurrent() || !agentBroker?.status(node.id)?.connected) {
          fail(409, "连接测试已过期，或节点、Agent 注册、库存已变化，请重新测试连接", "ONBOARDING_PREVIEW_STALE");
        }
      };
      assertReady();
      const candidate = validateInventory({ ...current, nodes: [...current.nodes, node] });
      const { state, deployment } = await onCommitted(
        () => deploymentService.applyPrepared(current, candidate, [node.id], { onlyChanges: true, assertReady }),
        () => this.#agentPreviews.deleteWhere(review => review.node.id === node.id),
      );
      this.#options.addEvent("success", `已添加 Agent 受管节点 ${node.name}`, node.id);
      return { status: 201, payload: { node, ...this.#receipt(state), deployment } };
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
      return { status: 201, payload: { node, agentToken, ...this.#receipt(state), deployment: { applied: false, nodeIds: [], nodes: [], sessions: [] } } };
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
      payload: { node, ...this.#receipt(state), deployment },
    };
  }

  async decommission(
    nodeId: string,
    force = false,
    body: Record<string, unknown> = {},
    requestId: string = randomUUID(),
  ): Promise<{ state: Inventory; node: ManagedNode; forced: boolean }> {
    const { store, deploymentService } = this.#options;
    return this.#options.withDeploymentLock(async () => {
      const current = await store.read();
      assertInventoryRevision(body, store.revisionOf(current), "节点");
      const node = findNode(current, nodeId);
      // An empty target list skips all remote work. The removed ID is still
      // locked and journaled until the credential revocation is durable.
      const inventory = force ? forgetNode(current, node) : removeNode(current, node);
      const { state } = await onCommitted(
        () => deploymentService.applyPrepared(current, inventory, force ? [] : [nodeId], {
          applyFailureStatus: 500,
          prepareState: () => Promise.all([
            store.prepareOspfDraftUpdates(current, domain => detachOspfMember(domain, node)),
            store.retirements.prepare(node, force, requestId),
          ]),
        }),
        () => {
          this.#deliveries.evict(nodeId);
          this.#agentPreviews.deleteWhere(preview => preview.node.id === nodeId);
        },
      );
      if (force) logger.warn("受管节点已强制删除", { nodeId });
      else logger.info("受管节点已删除", { nodeId });
      return { state, node, forced: force };
    }, { waitForActive: true, waitForNode: nodeId });
  }
}
