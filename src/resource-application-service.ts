import type { WithDeploymentLock } from "./deployment-coordinator.js";
import { createConfigPreflight, preflightDisabledResource } from "./config-preflight.js";
import { createIbgpApplicationService } from "./ibgp-application-service.js";
import { createOspfApplicationService } from "./ospf-application-service.js";
import { createSourcePolicyService } from "./source-policy-service.js";
import { createRouteProtocolService } from "./route-protocol-service.js";
import { createPolicyApplicationService } from "./policy-application-service.js";
import { assertInventoryRevision } from "./preview-cache.js";
import type { ChangeEvent } from "../packages/contracts/src/api.js";
import type {
  Inventory,
  ManagedNode,
} from "../packages/contracts/src/inventory.js";
import type { MutationService } from "./application-contracts.js";
import {
  normalizeNode,
  normalizePeer,
  inspectNode,
} from "./bird.js";
import { createRpkiApplicationService } from "./rpki-application-service.js";
import type { DeploymentService } from "./deployment-service.js";
import { fail } from "./errors.js";
import {
  findNode,
  findPeer,
} from "./inventory-domain.js";
import { createIrrSync } from "./irr-sync.js";
import { resolveIrrAsSet } from "./irr-as-set.js";
import type { NodeOnboardingService } from "./node-onboarding-service.js";
import type { SessionApplicationService } from "./session-application-service.js";
import type { InventoryStore } from "./store.js";
import { logger } from "./logger.js";
import { restoreSecretPlaceholders } from "./inventory-redaction.js";

interface ResourceApplicationServiceOptions {
  resolveIrr?: typeof resolveIrrAsSet;
  store: InventoryStore;
  deploymentService: DeploymentService;
  nodeOnboarding: NodeOnboardingService;
  sessions: SessionApplicationService;
  withDeploymentLock: WithDeploymentLock;
  makeId(prefix: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
}

export function createResourceApplicationService(
  options: ResourceApplicationServiceOptions,
): MutationService & ReturnType<typeof createIrrSync> {
  const store = options.store;
  const resolveIrr = options.resolveIrr ?? resolveIrrAsSet;
  const events = (): ChangeEvent[] => options.getEvents();
  const makeId = options.makeId;
  const event = (level: string, message: unknown, nodeId?: string | null): ChangeEvent => {
    logger.info("记录资源变更", {
      level,
      nodeId: nodeId ?? null,
      message: String(message ?? "").slice(0, 500),
    });
    return options.addEvent(level, message, nodeId);
  };
  const withDeploymentLock = options.withDeploymentLock;
  const mutateAndApply = options.deploymentService.mutateAndApply.bind(options.deploymentService);

  // A resource's former and current scope are candidates. The deployment
  // service renders both snapshots once and commits only the changed nodes.
  const mutateResources: DeploymentService["mutateAndApply"] = (mutator, scope, hooks) =>
    mutateAndApply(mutator, scope, { ...hooks, onlyChanges: true });

  function assertPrepared(revision: number | null, snapshot: Inventory): void {
    if (revision !== store.revisionOf(snapshot)) fail(409, "库存在预检或同步期间已变化，请重新加载并对比，草稿已保留", "STATE_CONFLICT");
  }

  const previewConfigs = createConfigPreflight(options);
  const checkDisabled = preflightDisabledResource.bind(null, options.deploymentService);

  async function discardDomainLayout(kind: "ospf" | "ibgp", domainId: string) {
    try {
      await store.deleteTopologyLayout(kind, domainId);
    } catch (error) {
      // The routing change is already committed.
      logger.warn("域已删除，但未能清理拓扑坐标", { kind, domainId, error: String(error) });
    }
  }

  const operations = { store, makeId, event, events, previewConfigs, mutateResources, checkDisabled, assertPrepared };
  const domainOperations = { ...operations, discardDomainLayout, withDeploymentLock };
  return {
    ...createIbgpApplicationService(domainOperations),
    ...createOspfApplicationService(domainOperations),
    ...createRouteProtocolService(operations),
    ...createSourcePolicyService(operations),
    ...createRpkiApplicationService(operations),
    ...createPolicyApplicationService(operations, resolveIrr),
    ...createIrrSync({ ...options, addEvent: event }, resolveIrr),
    createNodeSetupScript: (body) => options.nodeOnboarding.createSetupScript(body),
    createNodeReinstallScript: (nodeId) => options.nodeOnboarding.createReinstallScript(nodeId),
    getNodeSetupScript: (deliveryToken) => options.nodeOnboarding.getSetupScript(deliveryToken),
    createNodeAgentUpgradeScript: (nodeId) => options.nodeOnboarding.createAgentUpgradeScript(nodeId),
    promoteNodeToAgent: (nodeId) => options.nodeOnboarding.promoteToAgent(nodeId),
    testNode: (body, signal) => options.nodeOnboarding.test(body, signal),
    createNode: (body) => options.nodeOnboarding.create(body),

    async updateNode(nodeId, body) {
      const { state, result: node, deployment } = await mutateAndApply((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "节点");
        const index = draft.nodes.findIndex((item) => item.id === nodeId);
        const previous = draft.nodes[index];
        if (!previous) fail(404, "受管节点不存在");
        const updated = normalizeNode({ ...previous, ...body, id: nodeId });
        const immutableDeploymentFields: Array<keyof ManagedNode> = [
          "transport", "sshUser", "sshIdentity", "deploymentMode",
          "mainConfigPath", "generatedConfigPath", "socketPath",
        ];
        if (immutableDeploymentFields.some((field) => updated[field] !== previous[field])) {
          fail(409, "节点的管理方式、SSH 用户、部署模式和配置路径不可直接修改；请先删除节点并重新添加");
        }
        draft.nodes[index] = updated;
        return updated;
      }, [nodeId], {
        onlyChanges: true,
        resync: body.resync === true,
        async checkNode(updated) {
          const runtime = await inspectNode(updated);
          if (!runtime.reachable) fail(422, runtime.error || `${updated.name} 的 BIRD 控制 Socket 不可用，请先恢复 BIRD 运行状态`);
          if (!runtime.bird2) fail(422, `${updated.name} 需要运行 BIRD 2，当前版本无法执行配置更新`);
        },
      });
      event("success", `已更新受管节点 ${node.name}`, node.id);
      return { status: 200, payload: { node, inventory: state, deployment, events: events() } };
    },

    async deleteNode(nodeId, force, body) {
      const { state, node, forced } = await options.nodeOnboarding.decommission(nodeId, force, body);
      const cleanup = node.transport === "agent" ? "受管配置和 Agent 服务"
        : node.transport === "ssh" ? "受管配置和控制器公钥" : "本机受管配置";
      event(forced ? "warning" : "success", forced
        ? `已强制删除受管节点 ${node.name}，请手动清理${cleanup}`
        : `已清理受管配置并删除节点 ${node.name}`, nodeId);
      return {
        status: 200,
        payload: {
          inventory: state,
          cleanupRequired: forced,
          deployment: { applied: !forced, nodeIds: [node.id], nodes: [{ id: node.id, name: node.name }], sessions: [] },
          events: events(),
        },
      };
    },

    async createPeer(nodeId, body) {
      const peer = normalizePeer({ ...body, id: makeId("peer"), nodeId, managedBy: undefined });
      const { state } = await mutateAndApply((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "Peer");
        findNode(draft, nodeId);
        draft.peers.push(peer);
      }, []);
      event("success", `已添加外部 Peer ${peer.name}`, nodeId);
      return { status: 201, payload: { peer, inventory: state, events: events() } };
    },

    async updatePeer(peerId, body) {
      const { state, result: peer, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "Peer");
        const index = draft.peers.findIndex((item) => item.id === peerId);
        const previous = draft.peers[index];
        if (!previous) fail(404, "远端 Peer 不存在");
        if (previous.managedBy?.kind === "ibgp-domain") fail(409, "该 Peer 由 iBGP 管理，请在 iBGP 管理中修改");
        const updated = normalizePeer({
          ...previous,
          ...restoreSecretPlaceholders(body, previous),
          id: peerId,
          nodeId: previous.nodeId,
          managedBy: undefined,
        });
        draft.peers[index] = updated;
        return updated;
      }, (updated) => [updated.nodeId]);
      event("success", `已更新外部 Peer ${peer.name}`, peer.nodeId);
      return { status: 200, payload: { peer, inventory: state, deployment, events: events() } };
    },

    async deletePeer(peerId, body = {}) {
      const { state, result: peer } = await mutateAndApply((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "Peer");
        const target = findPeer(draft, peerId);
        if (target.managedBy?.kind === "ibgp-domain") fail(409, "该 Peer 由 iBGP 管理，请在 iBGP 管理中删除邻接");
        if (draft.sessions.some((item) => item.peerId === target.id)) fail(409, "请先移除该 Peer 的会话");
        draft.peers = draft.peers.filter((item) => item.id !== target.id);
        return target;
      }, []);
      event("success", `已删除外部 Peer ${peer.name}`, peer.nodeId);
      return { status: 200, payload: { inventory: state, events: events() } };
    },

    previewSession: (body, signal) => options.sessions.preview(body, signal),
    getSessionContext: (nodeId, peerId, previewId) => options.sessions.editorContext(nodeId, peerId, previewId),
    applySession: (body) => options.sessions.apply(body),
    deleteSession: (sessionId, body) => options.sessions.delete(sessionId, body),
  };
}
