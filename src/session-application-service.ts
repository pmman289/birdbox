import { SshTargets } from "./ssh-targets.js";
import { isDeepStrictEqual } from "node:util";
import { assertPreviewRevision } from "./config-preflight.js";
import type { WithDeploymentLock } from "./deployment-coordinator.js";
import type { ChangeEvent } from "../packages/contracts/src/api.js";
import { PreviewCache, previewHash } from "./preview-cache.js";
import type {
  BgpSession,
  Inventory,
  ManagedNode,
} from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import {
  normalizeSession,
  validateInventory,
} from "./bird.js";
import { DeploymentValidationError, type DeploymentService } from "./deployment-service.js";
import { fail, optionalRecord, record, safeErrorMessage, type UnknownRecord } from "./errors.js";
import { configForNode, configBundleForNode, findNode, findPeer, findPolicyResource } from "./inventory-domain.js";
import type { InventoryStore } from "./store.js";
import { errorContext, logger } from "./logger.js";
import { extractBgpProtocolConfig } from "../packages/contracts/src/config-snippet.js";
import { resolveSubmittedSecrets, restoreSecretPlaceholders } from "./inventory-redaction.js";
import { configDiff } from "./config-diff.js";

interface PreparedSession {
  inventory: Inventory;
  node: ManagedNode;
  session: BgpSession;
  bundle: ReturnType<typeof configBundleForNode>;
}

function sessionPayload({ session, bundle }: PreparedSession) {
  return {
    session,
    config: bundle.main,
    sessionConfig: extractBgpProtocolConfig(bundle.main, session.protocolName) ?? "",
  };
}

interface SessionApplicationServiceOptions {
  store: InventoryStore;
  deploymentService: DeploymentService;
  withDeploymentLock: WithDeploymentLock;
  makeId(prefix: string): string;
  addEvent(level: string, message: unknown, nodeId?: string | null): ChangeEvent;
  getEvents(): ChangeEvent[];
}

export class SessionApplicationService {
  readonly #options: SessionApplicationServiceOptions;
  readonly #previews = new PreviewCache<{ session: BgpSession }>();

  constructor(options: SessionApplicationServiceOptions) {
    this.#options = options;
  }

  async editorContext(nodeId: string, peerId: string, previewId?: string) {
    const state = await this.#options.store.read();
    findNode(state, nodeId);
    const peer = findPeer(state, peerId);
    if (peer.nodeId !== nodeId || peer.managedBy?.kind === "ibgp-domain") fail(400, "所选 Peer 不属于该节点的 eBGP 管理");
    const inventoryRevision = this.#options.store.revisionOf(state);
    const session = state.sessions.find(s => s.nodeId === nodeId && s.peerId === peerId) ?? null;
    const ticket = this.#previews.get(previewId);
    // Compare before redaction. A password-only edit looks identical in the
    // browser, and a runtime RPC may hang while the node is offline.
    const matchesPreview = ticket && ticket.session.nodeId === nodeId && ticket.session.peerId === peerId
      ? inventoryRevision !== null && ticket.revision !== null && inventoryRevision > ticket.revision
        && isDeepStrictEqual(ticket.session, session)
      : null;
    return { status: 200, payload: { inventoryRevision, session, ...(previewId ? { matchesPreview } : {}) } };
  }

  #assertRevision(state: Inventory, body: Record<string, unknown>) {
    if (body.inventoryRevision !== undefined && body.inventoryRevision !== this.#options.store.revisionOf(state)) fail(409, "库存已变化，eBGP 草稿已保留，请对比最新配置并重新预检", "STATE_CONFLICT");
  }

  async preview(body: Record<string, unknown>, signal?: AbortSignal) {
    const startedAt = Date.now();
    const { store, deploymentService } = this.#options;
    logger.info("开始预检会话配置");
    try {
      const state = await store.read();
      this.#assertRevision(state, body);
      const revision = store.revisionOf(state);
      const candidate = this.#prepareSession(state, body);
      const previousConfig = configForNode(state, candidate.node);
      const validation = await deploymentService.preflight(candidate.node, candidate.bundle, signal, new SshTargets(state));
      await assertPreviewRevision(store, revision, signal);
      const candidateHash = previewHash(candidate.session);
      const previewId = this.#previews.issue(validation.ok ? { session: candidate.session, revision, hash: candidateHash } : null);
      logger.info("会话配置预检完成", { valid: validation.ok, durationMs: Date.now() - startedAt });
      return {
        status: validation.ok ? 200 : 422,
        payload: {
          valid: validation.ok,
          inventoryRevision: revision,
          previewId, candidateHash, previousConfig,
          diff: configDiff(previousConfig, candidate.bundle.main),
          ...sessionPayload(candidate),
          validation,
          events: this.#options.getEvents(),
        },
      };
    } catch (error) {
      logger.error("会话配置预检异常", { durationMs: Date.now() - startedAt, ...errorContext(error) });
      throw error;
    }
  }

  async apply(body: Record<string, unknown>) {
    return this.#options.withDeploymentLock(async () => {
      let candidate: PreparedSession | undefined;
      try {
        const { store, deploymentService } = this.#options;
        const current = await store.read();
        this.#assertRevision(current, body);
        const token = this.#previews.get(body.previewId);
        if (body.mode !== undefined && body.mode !== "apply") fail(400, "eBGP 保存模式不合法");
        if ((body.mode === "apply" || body.previewId !== undefined) && !token) fail(409, "预检已失效，请重新预检当前草稿", "SESSION_PREVIEW_STALE");
        if (token && token.revision !== store.revisionOf(current)) fail(409, "库存已变化，请对比最新配置并重新预检", "STATE_CONFLICT");
        candidate = this.#prepareSession(current, token ? restoreSecretPlaceholders(body, token.session) : body, token?.session.id);
        const { session, node } = candidate;
        if (token && (session.id !== token.session.id || previewHash(session) !== token.hash || body.candidateHash !== token.hash)) fail(409, "eBGP 草稿已变化，请重新预检", "SESSION_PREVIEW_STALE");
        const { state: committed } = await deploymentService.applyPrepared(current, candidate.inventory, [node.id], { applyFailureStatus: 500 });
        this.#options.addEvent("success", `会话 ${session.protocolName} ${session.enabled ? "配置已应用" : "已停用"}`, node.id);
        logger.info("会话配置已应用", { nodeId: node.id, sessionId: session.id, enabled: session.enabled });
        return {
          status: session.enabled ? 202 : 200,
          payload: {
            applied: true,
            inventoryRevision: store.revisionOf(committed),
            enabled: session.enabled,
            established: false,
            ...sessionPayload(candidate),
            status: null,
            events: this.#options.getEvents(),
          },
        };
      } catch (error) {
        if (error instanceof DeploymentValidationError && candidate) {
          return {
            status: 422,
            payload: {
              error: "配置预检失败",
              valid: false,
              ...sessionPayload(candidate),
              validation: error.validation,
              events: this.#options.getEvents(),
            },
          };
        }
        logger.error("应用会话配置失败", { nodeId: candidate?.node.id, ...errorContext(error) });
        this.#options.addEvent("error", safeErrorMessage(error), candidate?.node.id);
        throw error;
      }
    });
  }

  async delete(sessionId: string, body: Record<string, unknown> = {}) {
    return this.#options.withDeploymentLock(async () => {
      const current = await this.#options.store.read();
      this.#assertRevision(current, body);
      const session = current.sessions.find((item) => item.id === sessionId);
      if (!session) fail(404, "会话不存在");
      if (session.managedBy?.kind === "ibgp-domain") fail(409, "该会话由 iBGP 管理，请在 iBGP 管理中删除邻接");
      const candidate = validateInventory({
        ...current,
        sessions: current.sessions.filter(item => item.id !== sessionId),
      });
      const { state } = await this.#options.deploymentService.applyPrepared(current, candidate, [session.nodeId], { applyFailureStatus: 500 });
      this.#options.addEvent("success", `已移除会话 ${session.protocolName}`, session.nodeId);
      logger.info("会话已删除", { nodeId: session.nodeId, sessionId });
      return { status: 200, payload: { inventory: state, inventoryRevision: this.#options.store.revisionOf(state), events: this.#options.getEvents() } };
    });
  }

  #prepareSession(state: Inventory, payloadValue: unknown, candidateId?: string): PreparedSession {
    const payload = record(payloadValue, "会话参数不能为空");
    const node = findNode(state, String(payload.nodeId ?? ""));
    const peer = findPeer(state, String(payload.peerId ?? ""));
    if (peer.nodeId !== node.id) fail(400, "所选 Peer 不属于该节点");
    if (peer.managedBy?.kind === "ibgp-domain") fail(409, "该会话由 iBGP 域管理，请在 iBGP 管理中同时修改两端配置");
    const requestedChannels = payload.channels
      && typeof payload.channels === "object"
      && !Array.isArray(payload.channels)
      ? payload.channels as UnknownRecord
      : {
          ipv4: {
            ...optionalRecord(payload.ipv4),
            enabled: true,
            exportDefineId: payload.exportDefineId ?? payload.prefixListId ?? null,
            importPolicy: payload.importPolicy,
            exportPolicy: payload.exportPolicy,
          },
          ipv6: { enabled: true },
        };
    for (const family of ["ipv4", "ipv6"] as const) {
      const requestedDefineId = optionalRecord(requestedChannels[family]).exportDefineId;
      const exportDefine = requestedDefineId === null
        || requestedDefineId === undefined
        || requestedDefineId === ""
        ? null
        : findPolicyResource(state, "defines", String(requestedDefineId));
      const expectedType = family === "ipv4" ? "cidr4" : "cidr6";
      if (
        exportDefine
        && (!("type" in exportDefine) || exportDefine.type !== expectedType || !exportDefine.enabled)
      ) {
        fail(400, `所选 Define 不是可用的 ${family.toUpperCase()} CIDR 类型`);
      }
      if (exportDefine && !resourceAppliesToNode(exportDefine, node.id)) {
        fail(400, "所选 CIDR Define 对该节点不可用");
      }
    }
    const existing = state.sessions.find((item) => item.nodeId === node.id && item.peerId === peer.id);
    const requestedBgp = resolveSubmittedSecrets(payload.bgp, existing?.bgp ?? null);
    const session = normalizeSession({
      id: existing?.id ?? candidateId ?? this.#options.makeId("session"),
      nodeId: node.id,
      peerId: peer.id,
      protocolName: payload.protocolName,
      localAddress: payload.localAddress,
      localAsn: payload.localAsn,
      localPort: payload.localPort,
      sessionType: "ebgp",
      bgp: requestedBgp,
      channels: requestedChannels,
      enabled: payload.enabled !== false,
    });
    const candidate = structuredClone(state);
    const index = candidate.sessions.findIndex((item) => item.id === session.id);
    if (index >= 0) candidate.sessions[index] = session;
    else candidate.sessions.push(session);
    const inventory = validateInventory(candidate);
    return { inventory, node, session, bundle: configBundleForNode(inventory, node) };
  }
}
