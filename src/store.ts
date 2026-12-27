import path from "node:path";

import type { Inventory, OspfDomain, TopologyPosition } from "../packages/contracts/src/inventory.js";
import type { OspfSavedDraft } from "../packages/contracts/src/api.js";
import { validateInventory } from "./bird-inventory.js";
import type { BirdboxError, StateDatabase, StateRecord, StateReplacement } from "./database.js";
import { fail } from "./errors.js";
import { CURRENT_INVENTORY_VERSION, inventoryVersion, migrateInventory, migrationArchiveKey } from "./inventory-migrations.js";
import { importInventoryFile, importSeedInventory } from "./legacy-inventory.js";
import { logger } from "./logger.js";
import { replaceAndConfirm, sameStoredValue } from "./state-confirmation.js";
import { SourcePolicyTasks } from "./source-policy-tasks.js";
import { BirdHistoryStore } from "./bird-history.js";
import { RetirementHistory } from "./retirement-history.js";

const INVENTORY_STATE_KEY = "inventory";
const NORMALIZATION_RETRIES = 3;

function currentInventory(value: unknown): Inventory {
  if (inventoryVersion(value) !== CURRENT_INVENTORY_VERSION) {
    fail(409, "库存格式已改变，请重启控制器核对迁移", "INVENTORY_VERSION_CHANGED");
  }
  return validateInventory(value, { allowInvalidResourceDependencies: true });
}

function candidate(value: unknown): Inventory {
  return inventoryVersion(value) === CURRENT_INVENTORY_VERSION ? validateInventory(value) : migrateInventory(value, false);
}

type OspfDrafts = Record<string, OspfSavedDraft>;

function nextDraftTimestamp(previous?: OspfSavedDraft): string {
  const earliest = previous ? Date.parse(previous.savedAt) + 1 : 0;
  return new Date(Math.max(Date.now(), earliest || 0)).toISOString();
}

function checkDraft(drafts: OspfDrafts, id: string, savedAt?: unknown): OspfSavedDraft | undefined {
  const draft = Object.hasOwn(drafts, id) ? drafts[id] : undefined;
  if (savedAt !== undefined && savedAt !== (draft?.savedAt ?? null)) {
    fail(409, "OSPF 草稿已被其他操作修改，请对比后重新预检", "STATE_CONFLICT");
  }
  return draft;
}

interface InventoryStoreOptions {
  database: StateDatabase;
  dataDir: string;
  nodesPath: string;
  legacySessionPath: string;
  stateKey?: string;
}

type TopologyKind = "ospf" | "ibgp";
type Layout = Record<string, TopologyPosition>;
type Layouts = Record<string, Layout>;

export class InventoryStore {
  readonly sourcePolicyTasks: SourcePolicyTasks;
  readonly retirements: RetirementHistory;
  readonly birdHistory: BirdHistoryStore;
  private readonly database: StateDatabase;
  private readonly stateKey: string;
  private readonly inventoryPath: string;
  private readonly nodesPath: string;
  private readonly legacySessionPath: string;
  private readonly revisions: WeakMap<Inventory, number>;
  private initialization: Promise<void> | null;
  #mutations = Promise.resolve();

  constructor({ database, dataDir, nodesPath, legacySessionPath, stateKey = INVENTORY_STATE_KEY }: InventoryStoreOptions) {
    this.sourcePolicyTasks = new SourcePolicyTasks(database, stateKey);
    this.retirements = new RetirementHistory(database, stateKey);
    this.birdHistory = new BirdHistoryStore(database, stateKey);
    this.database = database;
    this.stateKey = stateKey;
    this.inventoryPath = path.join(dataDir, "inventory.json");
    this.nodesPath = nodesPath;
    this.legacySessionPath = legacySessionPath;
    this.revisions = new WeakMap();
    this.initialization = null;
  }

  async initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = this.#initialize().catch((error) => {
        this.initialization = null;
        throw error;
      });
    }
    return this.initialization;
  }

  async #initialize(): Promise<void> {
    await this.database.initialize();
    let record = await this.database.readState<unknown>(this.stateKey);
    if (!record) record = await this.database.createState(this.stateKey, await this.loadLegacyInventory());
    await this.#normalize(record);
  }

  async read(): Promise<Inventory> {
    await this.initialize();
    // Read requests never advance the revision while a deployment is in flight.
    const record = await this.database.readState<unknown>(this.stateKey);
    if (!record) throw new Error("Birdbox 库存状态不存在");
    return this.#track(currentInventory(record.value), record.revision);
  }

  revisionOf(value: Inventory): number | null {
    return this.revisions.get(value) ?? null;
  }

  async #normalize(record: StateRecord<unknown> | null): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      if (!record) throw new Error("Birdbox 库存状态不存在");
      const normalized = migrateInventory(record.value);
      if (sameStoredValue(normalized, record.value)) return;
      const archiveKey = migrationArchiveKey(this.stateKey, record.revision);
      try {
        const written = await replaceAndConfirm(this.database, this.stateKey, record.revision, normalized, {
          key: archiveKey, expectedRevision: 0, value: record.value,
        });
        logger.info("库存迁移已完成", {
          fromVersion: inventoryVersion(record.value), toVersion: normalized.version,
          revision: written.revision, archiveKey,
        });
        return;
      } catch (error) {
        if ((error as Partial<BirdboxError>)?.code !== "STATE_CONFLICT" || attempt >= NORMALIZATION_RETRIES) throw error;
        const latest = await this.database.readState<unknown>(this.stateKey);
        if (latest?.revision === record.revision) {
          fail(409, "库存升级前的备份已存在，拒绝覆盖", "INVENTORY_ARCHIVE_CONFLICT");
        }
        record = latest;
      }
    }
  }

  async loadLegacyInventory(): Promise<Inventory> {
    return await importInventoryFile(this.inventoryPath) ?? this.createInitialInventory();
  }

  async createInitialInventory(): Promise<Inventory> {
    return importSeedInventory(this.nodesPath, this.legacySessionPath);
  }

  async write(value: unknown): Promise<Inventory> {
    const tracked = this.revisions.has(value as Inventory);
    return this.replace(tracked ? value as Inventory : await this.read(), value);
  }

  async replace(current: Inventory, value: unknown, ...companions: StateReplacement[]): Promise<Inventory> {
    await this.initialize();
    const revision = this.revisions.get(current);
    if (!revision) fail(409, "无法确认库存版本，请刷新后重试", "STATE_CONFLICT");
    const normalized = candidate(value);
    // write(trackedObject) also permits an in-place edit. In that case only
    // the persisted record can supply the actual pre-change snapshot.
    let before = current;
    if (value === current) {
      const persisted = await this.database.readState<unknown>(this.stateKey);
      if (persisted?.revision !== revision) fail(409, "库存版本已变化", "STATE_CONFLICT");
      before = currentInventory(persisted.value);
    }
    const history = await this.birdHistory.prepare(revision, before, normalized);
    const written = await replaceAndConfirm(this.database, this.stateKey, revision, normalized, ...companions, ...history);
    return this.#track(normalized, written.revision);
  }

  /** Candidate drafts live separately from active inventory, so unrelated
   * deployments cannot accidentally publish an unapplied OSPF change. */
  async readOspfDrafts(): Promise<OspfDrafts> {
    return (await this.database.readState<OspfDrafts>(`${this.stateKey}_ospf_drafts`))?.value ?? {};
  }

  async readOspfDraft(id: string, savedAt?: unknown): Promise<OspfSavedDraft | undefined> {
    return checkDraft(await this.readOspfDrafts(), id, savedAt);
  }

  /** UI coordinates have their own CAS record and never invalidate a reviewed
   * routing candidate or wait for a remote deployment. */
  async readTopologyLayouts(kind: TopologyKind): Promise<Layouts> {
    return (await this.database.readState<Layouts>(`${this.stateKey}_${kind}_layouts`))?.value ?? {};
  }

  async saveTopologyLayout(kind: TopologyKind, scope: string, layout: Layout): Promise<Layout> {
    const record = await this.database.mutateState<Layouts, Layout>(`${this.stateKey}_${kind}_layouts`, {}, layouts => {
      const merged = { ...layouts[scope], ...layout };
      return { value: { ...layouts, [scope]: merged }, result: merged };
    });
    return record.result ?? {};
  }

  async deleteTopologyLayout(kind: TopologyKind, domainId: string): Promise<void> {
    await this.database.mutateState<Layouts, void>(`${this.stateKey}_${kind}_layouts`, {}, layouts => {
      const scope = `domain:${domainId}`;
      if (!Object.hasOwn(layouts, scope)) return {};
      delete layouts[scope];
      return { value: layouts };
    });
  }

  async saveOspfDraft(domain: OspfDomain, inventoryRevision: number | null, expected?: unknown): Promise<string> {
    const committed = await this.database.mutateState<OspfDrafts, void>(`${this.stateKey}_ospf_drafts`, {}, drafts => {
      const previous = checkDraft(drafts, domain.id, expected);
      const savedAt = nextDraftTimestamp(previous);
      return { value: { ...drafts, [domain.id]: { domain, inventoryRevision, savedAt } } };
    });
    return committed.value[domain.id]!.savedAt;
  }

  /** Decommission owns every draft referencing the retired node. Include even
   * an absent row in the CAS so an overlapping insert cannot leave a dangling
   * membership. Unrelated drafts keep their individual edit versions. */
  async prepareOspfDraftUpdates(current: Inventory, update: (domain: OspfDomain) => OspfDomain): Promise<StateReplacement> {
    const revision = this.revisionOf(current);
    if (revision === null) fail(409, "无法确认库存版本，请刷新后重试", "STATE_CONFLICT");
    const key = `${this.stateKey}_ospf_drafts`;
    const record = await this.database.readState<OspfDrafts>(key);
    const drafts = { ...record?.value };
    for (const [id, previous] of Object.entries(drafts)) {
      const domain = update(previous.domain);
      if (domain === previous.domain) continue;
      // A stale draft must still be reviewed against the intervening changes.
      const inventoryRevision = previous.inventoryRevision === revision ? revision + 1 : previous.inventoryRevision;
      drafts[id] = { ...previous, domain, inventoryRevision, savedAt: nextDraftTimestamp(previous) };
    }
    return { key, expectedRevision: record?.revision ?? 0, value: drafts };
  }

  /** Stash the expected revision before any remote work. Applying a domain
   * consumes its draft in the same transaction as inventory and journal. */
  async prepareOspfDraftRemoval(domainId: string, savedAt?: unknown): Promise<StateReplacement | undefined> {
    const key = `${this.stateKey}_ospf_drafts`;
    const record = await this.database.readState<OspfDrafts>(key);
    if (!checkDraft(record?.value ?? {}, domainId, savedAt) || !record) return;
    const next = { ...record.value };
    delete next[domainId];
    return { key, expectedRevision: record.revision, value: next };
  }

  async deleteOspfDraft(domainId: string, savedAt?: unknown): Promise<void> {
    const removal = await this.prepareOspfDraftRemoval(domainId, savedAt);
    if (!removal) fail(404, "OSPF 域不存在");
    await this.database.replaceState(removal.key, removal.expectedRevision, removal.value);
  }

  async mutate<Result>(mutator: (draft: Inventory) => Promise<Result> | Result): Promise<{ state: Inventory; result: Result | undefined }> {
    // Keep local callbacks ordered. Use the same conditional transaction as
    // deployments so a direct edit cannot bypass history or revive a retired
    // target. An outside writer causes a conflict, never a callback replay.
    const operation = this.#mutations.then(async () => {
      const current = await this.read();
      const draft = structuredClone(current);
      const result = await mutator(draft);
      return { state: await this.replace(current, draft), result };
    });
    this.#mutations = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #track(value: Inventory, revision: number): Inventory {
    this.revisions.set(value, revision);
    return value;
  }
}
