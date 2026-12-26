import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { StateDatabase, StateReplacement } from "./database.js";
import { fail } from "./errors.js";
import { logger } from "./logger.js";

interface CredentialRecord {
  nodeId: string;
  tokenHash: string;
  additionalTokenHashes?: string[];
  /** Only the original credential issued for this SSH target can promote it. */
  sshMigrationTarget?: string;
  /** Position in [original, ...additional] of the last activated installer. */
  activeTokenIndex?: number;
  createdAt: string;
  revokedAt: string | null;
}

const CREDENTIALS_KEY = "agent_credentials";
const validHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);

function assertCredentials(records: CredentialRecord[]): void {
  const ids = new Set<string>();
  for (const item of records) {
    if (!item || typeof item.nodeId !== "string" || !item.nodeId || ids.has(item.nodeId)
      || (item.sshMigrationTarget !== undefined && !validHash(item.sshMigrationTarget))
      || !validHash(item.tokenHash) || typeof item.createdAt !== "string"
      || (item.revokedAt !== null && typeof item.revokedAt !== "string")
      || (item.activeTokenIndex !== undefined && (!Number.isSafeInteger(item.activeTokenIndex)
        || item.activeTokenIndex < 0 || item.activeTokenIndex > (item.additionalTokenHashes?.length ?? 0)))
      || (item.additionalTokenHashes !== undefined
        && (!Array.isArray(item.additionalTokenHashes) || !item.additionalTokenHashes.every(validHash)))) {
      fail(503, "Agent 凭据记录损坏或重复，请核对持久化数据", "INVALID_AGENT_CREDENTIALS");
    }
    ids.add(item.nodeId);
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The persisted credential set and the in-process cache must agree before
 * a new credential is returned. An ambiguous commit closes only that node. */
export class AgentCredentials {
  readonly #credentials = new Map<string, CredentialRecord>();
  readonly #uncertainCredentials = new Set<string>();
  readonly #removed = new Set<string>();
  #credentialWrites: Promise<void> = Promise.resolve();

  constructor(private readonly database: StateDatabase, private readonly disconnect: (id: string) => void) {}

  async initialize(): Promise<void> {
    const state = await this.database.readState<CredentialRecord[]>(CREDENTIALS_KEY)
      ?? await this.database.createState<CredentialRecord[]>(CREDENTIALS_KEY, [])
      ?? await this.database.readState<CredentialRecord[]>(CREDENTIALS_KEY);
    if (!state || !Array.isArray(state.value)) fail(503, "Agent 凭据记录格式无效", "INVALID_AGENT_CREDENTIALS");
    assertCredentials(state.value);
    this.#credentials.clear();
    for (const record of state.value) this.#credentials.set(record.nodeId, record);
  }

  async ensureKnown(nodeId: string): Promise<void> {
    if (!this.#uncertainCredentials.has(nodeId)) return;
    try {
      await this.#writeCredential(nodeId, async () => undefined);
    } catch {
      fail(503, "Agent 凭据暂时无法确认", "AGENT_CREDENTIALS_UNAVAILABLE");
    }
  }

  #writeCredential<T>(nodeId: string, operation: () => Promise<T>): Promise<T> {
    const write = this.#credentialWrites.then(async () => {
      // A later reinstall must not bring back a credential that a prior
      // unacknowledged rotation or revocation might have invalidated.
      if (this.#uncertainCredentials.has(nodeId)) {
        const stored = await this.#readCredential(nodeId);
        if (stored) this.#credentials.set(nodeId, stored);
        this.#uncertainCredentials.delete(nodeId);
      }
      return operation();
    });
    // Do not keep a returned token, inventory, or rejection in the queue.
    this.#credentialWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  async #readCredential(nodeId: string) {
    const state = await this.database.readState<CredentialRecord[]>(CREDENTIALS_KEY, { waitForWriter: true });
    if (!state) fail(503, "Agent 凭据尚未初始化");
    assertCredentials(state.value);
    return state.value.find(item => item.nodeId === nodeId);
  }

  #invalidateCredential(nodeId: string): void {
    this.#credentials.delete(nodeId);
    this.#uncertainCredentials.add(nodeId);
    this.disconnect(nodeId);
  }

  async #persistCredential(record: CredentialRecord): Promise<void> {
    const { nodeId } = record;
    let prepared = false;
    try {
      await this.database.mutateState<CredentialRecord[], void>(CREDENTIALS_KEY, [], current => {
        assertCredentials(current);
        prepared = true;
        return { value: [...current.filter(item => item.nodeId !== nodeId), record] };
      });
    } catch (error) {
      if (!prepared) throw error;
      let stored;
      try {
        stored = await this.#readCredential(nodeId);
      } catch {
        this.#invalidateCredential(nodeId);
        fail(503, "暂时无法确认 Agent 凭据是否已更新，请在数据库恢复后重试", "COMMIT_OUTCOME_UNKNOWN");
      }
      if (!isDeepStrictEqual(stored, record)) throw error;
    }
    this.#credentials.set(nodeId, record);
  }

  #newCredential(nodeId: string) {
    if (this.#removed.has(nodeId)) fail(503, "节点删除尚未完成，凭据正在撤销", "DEPLOYMENT_RECOVERY_PENDING");
    const token = randomBytes(32).toString("base64url");
    const record: CredentialRecord = { nodeId, tokenHash: hashToken(token), createdAt: new Date().toISOString(), revokedAt: null };
    return { token, record };
  }

  /** A node added without an earlier setup receives its first credential in
   * the inventory transaction. Keep setup/reinstall credentials unchanged. */
  async provisionNode<T>(
    nodeId: string, commit: (...changes: StateReplacement[]) => Promise<T>,
  ): Promise<{ state: T; agentToken?: string }> {
    return this.#writeCredential(nodeId, async () => {
      if (this.hasCredential(nodeId)) return { state: await commit() };
      const { token, record } = this.#newCredential(nodeId);
      const current = await this.database.readState<CredentialRecord[]>(CREDENTIALS_KEY);
      if (!current) fail(503, "Agent 凭据尚未初始化");
      assertCredentials(current.value);
      let state: T;
      try {
        state = await commit({
          key: CREDENTIALS_KEY, expectedRevision: current.revision,
          value: [...current.value.filter(item => item.nodeId !== nodeId), record],
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "COMMIT_OUTCOME_UNKNOWN") this.#invalidateCredential(nodeId);
        throw error;
      }
      this.#credentials.set(nodeId, record);
      return { state, agentToken: token };
    });
  }

  async issueToken(nodeId: string, { preserveExisting = false, sshMigrationTarget }: {
    preserveExisting?: boolean; sshMigrationTarget?: string;
  } = {}): Promise<string> {
    return this.#writeCredential(nodeId, async () => {
      const { token, record } = this.#newCredential(nodeId);
      if (sshMigrationTarget !== undefined) {
        if (preserveExisting || !validHash(sshMigrationTarget)) fail(400, "Agent 迁移目标无效");
        record.sshMigrationTarget = sshMigrationTarget;
      }
      const previous = this.#credentials.get(nodeId);
      const next = preserveExisting && previous?.revokedAt === null
        ? { ...previous, additionalTokenHashes: [...(previous.additionalTokenHashes ?? []), record.tokenHash] }
        : record;
      await this.#persistCredential(next);
      if (!preserveExisting) this.disconnect(nodeId);
      return token;
    });
  }

  matchesMigrationTarget(nodeId: string, identity: string | undefined, target: string): boolean {
    const record = this.#credentials.get(nodeId);
    return !!record && this.hasCredential(nodeId) && record.tokenHash === identity
      && !record.activeTokenIndex && record.sshMigrationTarget === target;
  }

  hasCredential(nodeId: string): boolean {
    return !this.#removed.has(nodeId) && this.#credentials.get(nodeId)?.revokedAt === null;
  }

  /** Once removal is committed, fail closed even if the credentials table
   * is unavailable. Normal rotation failures must preserve live access. */
  blockRemovedNode(nodeId: string): void {
    this.#removed.add(nodeId);
    this.disconnect(nodeId);
  }

  async revokeRemovedNode(nodeId: string): Promise<void> {
    this.blockRemovedNode(nodeId);
    await this.revoke(nodeId);
    this.#removed.delete(nodeId);
  }

  async revoke(nodeId: string): Promise<void> {
    await this.#writeCredential(nodeId, async () => {
      const record = this.#credentials.get(nodeId);
      if (!record) return;
      const revoked = { ...record, revokedAt: new Date().toISOString() };
      await this.#persistCredential(revoked);
      this.disconnect(nodeId);
    });
    logger.info("已撤销 Agent 凭据", { nodeId });
  }

  authenticate(nodeId: string, token: string): boolean {
    return this.identity(nodeId, token) !== null;
  }

  /** Old tokens may finish a delivery, but can no longer start an installer. */
  canRegister(nodeId: string, token: string): boolean {
    const identity = this.identity(nodeId, token);
    const record = this.#credentials.get(nodeId);
    return !!record && !!identity
      && [record.tokenHash, ...(record.additionalTokenHashes ?? [])].indexOf(identity) >= (record.activeTokenIndex ?? 0);
  }

  isActive(nodeId: string, identity: string): boolean {
    const record = this.#credentials.get(nodeId);
    const index = record?.activeTokenIndex ?? 0;
    return (index ? record?.additionalTokenHashes?.[index - 1] : record?.tokenHash) === identity;
  }

  /** Private queue identity. Never include this in public Agent status or logs. */
  identity(nodeId: string, token: string): string | null {
    if (!nodeId || this.#removed.has(nodeId) || typeof token !== "string" || token.length < 20 || token.length > 512) return null;
    const record = this.#credentials.get(nodeId);
    if (!record || record.revokedAt !== null) return null;
    const hash = hashToken(token);
    return [record.tokenHash, ...(record.additionalTokenHashes ?? [])].find(item => sameHash(item, hash)) ?? null;
  }

  /** Issuing a reinstall never displaces the running Agent. Activation is
   * serialized with rotation/removal and made durable before work changes hands. */
  async activate(
    nodeId: string, token: string, register: (identity: string, changed: boolean) => void,
    withHandover?: (operation: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    await this.ensureKnown(nodeId);
    await this.#writeCredential(nodeId, async () => {
      const record = this.#credentials.get(nodeId);
      const identity = this.identity(nodeId, token);
      if (!record || !identity) fail(401, "Agent 凭据无效或已撤销", "AGENT_AUTH_REQUIRED");
      const index = [record.tokenHash, ...(record.additionalTokenHashes ?? [])].indexOf(identity);
      const selected = record.activeTokenIndex ?? 0;
      if (index < selected) fail(409, "该节点已有更新的安装实例", "AGENT_REGISTRATION_REPLACED");
      if (index === selected) return register(identity, false);
      const transfer = async () => {
        await this.#persistCredential({ ...record, activeTokenIndex: index });
        if (this.#removed.has(nodeId)) fail(401, "Agent 凭据已撤销", "AGENT_AUTH_REQUIRED");
        register(identity, true);
      };
      if (withHandover) await withHandover(transfer);
      else await transfer();
    });
  }
}
