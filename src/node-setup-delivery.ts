import { createHash, randomBytes } from "node:crypto";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { AgentBroker } from "./agent-broker.js";
import { ensureAgentControllerUrl, prepareAgentSetup } from "./agent-setup-script.js";
import { fail } from "./errors.js";
import { ExpiringCache } from "./expiring-cache.js";
import { logger } from "./logger.js";
import { globalRpkiFileRequirements, type ManagedAgentNode, type ManagedSshNode } from "./node-onboarding-checks.js";
import { sshSetupScript } from "./ssh-setup-script.js";
import { SshTargets } from "./ssh-targets.js";

/** Pin the saved endpoint and both sides of the file transition. A fresh
 * inventory revision alone cannot prove which installer registered. */
export function sshMigrationTarget(previous: ManagedNode, next: ManagedAgentNode): string {
  return createHash("sha256").update(JSON.stringify([
    previous.id, previous.sshHost, previous.sshPort, previous.sshUser, previous.sshIdentity,
    previous.deploymentMode, previous.mainConfigPath, previous.generatedConfigPath, previous.socketPath,
    next.mainConfigPath, next.generatedConfigPath, next.socketPath,
  ])).digest("hex");
}

interface SetupOptions {
  controllerPublicKey(): string;
  agentControllerUrl?: string;
  agentBroker?: AgentBroker;
}

interface Delivery {
  nodeId: string;
  script: string;
  agentToken?: string;
  remaining: number;
}

const TTL_MS = 15 * 60_000;
const DOWNLOADS = 3;
const newId = () => randomBytes(24).toString("base64url");

/** The bearer URL is a separate, short-lived capability. Never extend its
 * lifetime when it is used, or return an installer for a revoked credential. */
export class NodeSetupDelivery {
  readonly #cache = new ExpiringCache<Delivery>(256, TTL_MS);
  readonly #base: string;

  constructor(private readonly options: SetupOptions) {
    this.#base = (options.agentControllerUrl ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
  }

  #publish(id: string, nodeId: string, script: string, agentToken?: string) {
    this.#cache.set(id, { nodeId, script, agentToken, remaining: DOWNLOADS });
    return `${this.#base}/api/nodes/setup-script/${id}`;
  }

  take(id: string): string {
    // No await between looking up the ticket and consuming a download.
    const ticket = this.#cache.get(id);
    if (!ticket || (ticket.agentToken && !this.options.agentBroker?.canRegister(ticket.nodeId, ticket.agentToken))) {
      this.#cache.delete(id);
      fail(404, "准备脚本不存在或已过期");
    }
    if (--ticket.remaining === 0) this.#cache.delete(id);
    return ticket.script;
  }

  evict(nodeId: string, transport?: "ssh" | "agent") {
    this.#cache.deleteWhere(item => item.nodeId === nodeId && (!transport || transport === (item.agentToken ? "agent" : "ssh")));
  }

  async agent(node: ManagedAgentNode, inventory: Inventory, preserveExisting: boolean) {
    const { agentBroker } = this.options;
    if (!agentBroker) fail(503, "Agent 通信服务尚未初始化");
    ensureAgentControllerUrl(this.#base);
    const rpkiRequirements = globalRpkiFileRequirements(inventory);
    // Validate the installer and reserve its delivery ID before rotating a live credential.
    const previous = inventory.nodes.find(item => item.id === node.id && item.transport === "ssh");
    const migration = previous?.deploymentMode === "legacy";
    const render = prepareAgentSetup(node, this.#base, rpkiRequirements, migration);
    const id = newId();
    const token = await agentBroker.issueToken(node.id, {
      preserveExisting, ...(previous ? { sshMigrationTarget: sshMigrationTarget(previous, node) } : {}),
    });
    const script = render(token);
    if (!preserveExisting) this.evict(node.id, "agent");
    const setupScriptUrl = this.#publish(id, node.id, script.script, token);
    logger.info("节点 Agent 准备脚本已生成", { nodeId: node.id, preserveExisting });
    return { status: 200, payload: { ...script, setupScriptUrl, publicKey: "", agentToken: token, nodeId: node.id, rpkiRequirements } };
  }

  ssh(node: ManagedSshNode, inventory: Inventory) {
    new SshTargets(inventory).check(node);
    const rpkiRequirements = globalRpkiFileRequirements(inventory);
    const publicKey = this.options.controllerPublicKey();
    const script = sshSetupScript(node, publicKey, rpkiRequirements);
    const setupScriptUrl = this.#publish(newId(), node.id, script.script);
    logger.info("节点 SSH 准备脚本已生成", { nodeId: node.id });
    return { status: 200, payload: { ...script, setupScriptUrl, publicKey, nodeId: node.id, rpkiRequirements } };
  }
}
