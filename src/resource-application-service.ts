import type { WithDeploymentLock } from "./deployment-coordinator.js";
import { createResourceOperations } from "./resource-operations.js";
import { resourceReceipt } from "./resource-change.js";
import { createBirdConfigService } from "./bird-config-service.js";
import { createIbgpApplicationService } from "./ibgp-application-service.js";
import { createOspfApplicationService } from "./ospf-application-service.js";
import { createSourcePolicyService } from "./source-policy-service.js";
import { createRouteProtocolService } from "./route-protocol-service.js";
import { createPolicyApplicationService } from "./policy-application-service.js";
import { assertInventoryRevision } from "./preview-cache.js";
import type { ChangeEvent } from "../packages/contracts/src/api.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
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
  const resolveIrr = options.resolveIrr ?? resolveIrrAsSet;
  const operations = createResourceOperations(options);
  const { store, makeId, event, events, mutateResources } = operations;

  return {
    ...createBirdConfigService(operations),
    ...createIbgpApplicationService(operations),
    ...createOspfApplicationService(operations),
    ...createRouteProtocolService(operations),
    ...createSourcePolicyService(operations),
    ...createRpkiApplicationService(operations),
    ...createPolicyApplicationService(operations, resolveIrr),
    ...createIrrSync({ ...options, addEvent: event }, resolveIrr),
    createNodeSetupScript: (body) => options.nodeOnboarding.createSetupScript(body),
    createNodeReinstallScript: (nodeId, body) => options.nodeOnboarding.createReinstallScript(nodeId, body),
    getNodeSetupScript: (deliveryToken) => options.nodeOnboarding.getSetupScript(deliveryToken),
    createNodeAgentUpgradeScript: (nodeId, body) => options.nodeOnboarding.createAgentUpgradeScript(nodeId, body),
    promoteNodeToAgent: (nodeId, body) => options.nodeOnboarding.promoteToAgent(nodeId, body),
    testNode: (body, signal) => options.nodeOnboarding.test(body, signal),
    createNode: (body) => options.nodeOnboarding.create(body),

    async updateNode(nodeId, body) {
      const { state, result: node, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "节点");
        if (body.id !== undefined && body.id !== nodeId) fail(409, "节点 ID 与提交目标不一致", "STATE_CONFLICT");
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
        resync: body.resync === true,
        async checkNode(updated) {
          const runtime = await inspectNode(updated);
          if (!runtime.reachable) fail(422, runtime.error || `${updated.name} 的 BIRD 控制 Socket 不可用，请先恢复 BIRD 运行状态`);
          if (!runtime.bird2) fail(422, `${updated.name} 需要运行 BIRD 2，当前版本无法执行配置更新`);
        },
      });
      event("success", `已更新受管节点 ${node.name}`, node.id);
      return { status: 200, payload: { node, ...resourceReceipt(operations, state, deployment) } };
    },

    async deleteNode(nodeId, force, body, requestId) {
      const { state, node, forced } = await options.nodeOnboarding.decommission(nodeId, force, body, requestId);
      const cleanup = node.transport === "agent" ? "受管配置和 Agent 服务"
        : node.transport === "ssh" ? "受管配置和控制器公钥" : "本机受管配置";
      event(forced ? "warning" : "success", forced
        ? `已强制删除受管节点 ${node.name}，请手动清理${cleanup}`
        : `已清理受管配置并删除节点 ${node.name}`, nodeId);
      return {
        status: 200,
        payload: {
          inventory: state,
          inventoryRevision: store.revisionOf(state),
          cleanupRequired: forced,
          retirementRequestId: requestId,
          deployment: { applied: !forced, nodeIds: [node.id], nodes: [{ id: node.id, name: node.name }], sessions: [] },
          events: events(),
        },
      };
    },

    async createPeer(nodeId, body) {
      // An editor can reserve a stable, random identity before its first
      // request. A later retry must never silently allocate a second peer.
      const reserved = body.candidateId;
      if (reserved !== undefined && (typeof reserved !== "string" || !/^peer_[0-9a-f]{24}$/.test(reserved))) {
        fail(400, "Peer 候选标识格式无效", "PEER_CANDIDATE_INVALID");
      }
      const peer = normalizePeer({ ...body, id: reserved ?? makeId("peer"), nodeId, managedBy: undefined });
      const { state, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "Peer");
        findNode(draft, nodeId);
        if (body.nodeId !== undefined && body.nodeId !== nodeId) fail(409, "Peer 所属节点与提交目标不一致", "STATE_CONFLICT");
        if (draft.peers.some(item => item.id === peer.id)) fail(409, "Peer ID 已存在，请重新加载", "STATE_CONFLICT");
        draft.peers.push(peer);
      }, []);
      event("success", `已添加外部 Peer ${peer.name}`, nodeId);
      return { status: 201, payload: { peer, ...resourceReceipt(operations, state, deployment) } };
    },

    async updatePeer(peerId, body) {
      const { state, result: peer, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "Peer");
        const index = draft.peers.findIndex((item) => item.id === peerId);
        const previous = draft.peers[index];
        if (!previous) fail(404, "远端 Peer 不存在");
        if (previous.managedBy?.kind === "ibgp-domain") fail(409, "该 Peer 由 iBGP 管理，请在 iBGP 管理中修改");
        if ((body.id !== undefined && body.id !== peerId) || (body.nodeId !== undefined && body.nodeId !== previous.nodeId)) {
          fail(409, "Peer 身份或所属节点与提交目标不一致", "STATE_CONFLICT");
        }
        const updated = normalizePeer({
          ...previous,
          ...body,
          id: peerId,
          nodeId: previous.nodeId,
          managedBy: undefined,
        });
        draft.peers[index] = updated;
        return updated;
      }, (updated) => [updated.nodeId]);
      event("success", `已更新外部 Peer ${peer.name}`, peer.nodeId);
      return { status: 200, payload: { peer, ...resourceReceipt(operations, state, deployment) } };
    },

    async deletePeer(peerId, body = {}) {
      const { state, result: peer, deployment } = await mutateResources((draft, current) => {
        assertInventoryRevision(body, store.revisionOf(current), "Peer");
        const target = findPeer(draft, peerId);
        if (target.managedBy?.kind === "ibgp-domain") fail(409, "该 Peer 由 iBGP 管理，请在 iBGP 管理中删除邻接");
        if (draft.sessions.some((item) => item.peerId === target.id)) fail(409, "请先移除该 Peer 的会话");
        draft.peers = draft.peers.filter((item) => item.id !== target.id);
        return target;
      }, []);
      event("success", `已删除外部 Peer ${peer.name}`, peer.nodeId);
      return { status: 200, payload: resourceReceipt(operations, state, deployment) };
    },

    previewSession: (body, signal) => options.sessions.preview(body, signal),
    getSessionContext: (nodeId, peerId, previewId) => options.sessions.editorContext(nodeId, peerId, previewId),
    applySession: (body) => options.sessions.apply(body),
    deleteSession: (sessionId, body) => options.sessions.delete(sessionId, body),
  };
}
