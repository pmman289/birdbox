import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  historyPinLimit, historyRetention, routingSections, type BirdSnapshot, type RoutingSection,
} from "../packages/contracts/src/bird-history.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import type { StateDatabase, StateReplacement } from "./database.js";
import { fail } from "./errors.js";
import { migrateInventory } from "./inventory-migrations.js";
import { redactDiagnostic } from "./secret-redaction.js";
import { replaceAndConfirm } from "./state-confirmation.js";

const bindingFields = [
  "transport", "sshHost", "sshPort", "sshUser", "sshIdentity", "deploymentMode",
  "mainConfigPath", "generatedConfigPath", "socketPath",
] as const;

export function sameBirdTarget(node: ManagedNode, other: ManagedNode | undefined) {
  return !!other && node.id === other.id && bindingFields.every(key => node[key] === other[key]);
}

interface Slot extends BirdSnapshot {
  nodeIds: string[];
  slot: number;
  generation: number;
}
interface Directory { version: 1; entries: Slot[] }
interface Snapshot { revision: number; inventory: Inventory }

function inventorySection(inventory: Inventory, key: RoutingSection) {
  if (key === "defines") {
    // Do not evict a usable revision on every scheduled IRR poll.
    return inventory.defines.map(item => "sync" in item ? { ...item, sync: undefined } : item);
  }
  return inventory[key] ?? [];
}

export function changedSections(before: Inventory, after: Inventory): RoutingSection[] {
  return (Object.keys(routingSections) as RoutingSection[]).filter(key =>
    !isDeepStrictEqual(inventorySection(before, key), inventorySection(after, key)));
}

function metadata({ revision, savedAt, nodeCount, sections, label, scopeChanged }: Slot): BirdSnapshot {
  return { revision, savedAt, nodeCount, sections, label, ...(scopeChanged && { scopeChanged }) };
}

function checkedEntries(value: Directory): Slot[] {
  if (value?.version !== 1 || !Array.isArray(value.entries) || value.entries.length > historyRetention
    || value.entries.some(e => !e || !Number.isSafeInteger(e.revision) || e.revision <= 0
      || !Number.isSafeInteger(e.slot) || e.slot < 0 || e.slot >= historyRetention
      || !Number.isSafeInteger(e.generation) || e.generation <= 0
      || typeof e.savedAt !== "string" || !Number.isFinite(Date.parse(e.savedAt))
      || !Number.isSafeInteger(e.nodeCount) || e.nodeCount < 0
      || (e.scopeChanged !== undefined && e.scopeChanged !== true)
      || !Array.isArray(e.nodeIds) || e.nodeIds.length !== e.nodeCount || new Set(e.nodeIds).size !== e.nodeCount
      || e.nodeIds.some(id => typeof id !== "string" || !id)
      || (e.label !== null && (typeof e.label !== "string" || !e.label || e.label.length > 64))
      || !Array.isArray(e.sections) || e.sections.some(key => !Object.hasOwn(routingSections, key)))
    || new Set(value.entries.map(e => e.slot)).size !== value.entries.length
    || new Set(value.entries.map(e => e.revision)).size !== value.entries.length) {
    fail(409, "路由配置历史目录无效，已保留原记录", "BIRD_HISTORY_INVALID");
  }
  return value.entries;
}

/** The small directory and one bounded slot join the inventory CAS. Listing
 * entries never fetches historical inventories, which can contain credentials. */
export class BirdHistoryStore {
  private readonly key: string;
  constructor(private readonly database: StateDatabase, private readonly stateKey: string) {
    this.key = stateKey.length <= 45 ? stateKey + "_bird_history"
      : "bird_history_" + createHash("sha256").update(stateKey.toLowerCase()).digest("hex").slice(0, 40);
  }

  async #directory() {
    const record = await this.database.readState<Directory>(this.key);
    return { version: record?.revision ?? 0, entries: record ? checkedEntries(record.value) : [] };
  }

  async list() {
    return (await this.#directory()).entries.map(metadata);
  }

  async read(revision: number, forRestore = false) {
    const { entries } = await this.#directory();
    const entry = entries.find(e => e.revision === revision);
    if (!entry) fail(404, "配置版本不存在或已轮换，请刷新历史列表", "BIRD_HISTORY_MISSING");
    if (forRestore && entry.scopeChanged) fail(409, "历史节点已移除或变更过接入目标，不能整版恢复。仍可查看和取回原生配置。", "BIRD_HISTORY_SCOPE");
    const row = await this.database.readState<Snapshot>(this.key + "_" + entry.slot);
    if (!row || row.revision !== entry.generation || row.value?.revision !== revision) {
      fail(409, "配置历史内容与目录不一致，请刷新核对", "BIRD_HISTORY_CHANGED");
    }
    const inventory = migrateInventory(row.value.inventory, false);
    if (!isDeepStrictEqual(entry.nodeIds, inventory.nodes.map(node => node.id))) {
      fail(409, "配置历史的节点目录不一致，已保留原记录", "BIRD_HISTORY_CHANGED");
    }
    return inventory;
  }

  #insert(entries: Slot[], revision: number, inventory: Inventory, sections: RoutingSection[], label: string | null) {
    const oldest = entries.length >= historyRetention ? entries.slice().reverse().find(e => e.label === null) : undefined;
    const slot = oldest?.slot ?? entries.length;
    if (slot >= historyRetention) fail(409, "没有可轮换的历史位置", "BIRD_HISTORY_FULL");
    const entry: Slot = {
      revision, slot, generation: (oldest?.generation ?? 0) + 1, label,
      nodeCount: inventory.nodes.length, nodeIds: inventory.nodes.map(node => node.id), savedAt: new Date().toISOString(), sections,
    };
    const row: StateReplacement = {
      key: this.key + "_" + slot, expectedRevision: entry.generation - 1, value: { revision, inventory },
    };
    return { entries: [entry, ...entries.filter(e => e.slot !== slot)], row };
  }

  async prepare(revision: number, before: Inventory, after: Inventory): Promise<StateReplacement[]> {
    const sections = changedSections(before, after);
    if (!sections.length) return [];
    const { version, entries } = await this.#directory();
    const key = this.key;
    const existing = entries.find(e => e.revision === revision);
    // A pinned snapshot may outlive its router. Persist the boundary in the
    // same transaction so reusing a node ID and paths cannot revive it.
    const next = existing ? undefined : this.#insert(entries, revision, before, sections, null);
    if (existing) existing.sections = sections;
    const updated = next?.entries ?? entries;
    if (sections.includes("nodes")) {
      const targets = new Map(after.nodes.map(node => [node.id, node]));
      const retired = new Set(before.nodes.filter(node => !sameBirdTarget(node, targets.get(node.id))).map(node => node.id));
      for (const entry of updated) {
        if (entry.nodeIds.some(id => retired.has(id))) entry.scopeChanged = true;
      }
    }
    return [{ key, expectedRevision: version, value: { version: 1, entries: updated } }, ...(next ? [next.row] : [])];
  }

  /** Caller owns the deployment lock. Pinning a backup never writes inventory. */
  async label(inventory: Inventory, current: number, revision: number, label: string | null, previous: string | null) {
    if (label !== null && (typeof label !== "string" || !label.trim() || label.length > 64
      || /[\x00-\x1f\x7f]/.test(label) || redactDiagnostic(label) !== label)) fail(400, "请输入 1 至 64 个字符的版本名称，不要包含凭据");
    await this.database.createState(this.key, { version: 1, entries: [] });
    const { version, entries } = await this.#directory();
    const existing = entries.find(e => e.revision === revision);
    if ((existing?.label ?? null) !== previous || (!existing && (revision !== current || !label))) {
      fail(409, "配置历史已变化，请刷新后重试", "BIRD_HISTORY_CHANGED");
    }
    if (label && !existing?.label && entries.filter(e => e.label).length >= historyPinLimit) {
      fail(409, "最多保留 " + historyPinLimit + " 个命名版本，请先取消一个保留", "BIRD_HISTORY_FULL");
    }
    const name = label?.trim() ?? null;
    const extra = existing ? undefined : this.#insert(entries, current, inventory, [], name);
    if (existing) existing.label = name;
    const value: Directory = { version: 1, entries: extra?.entries ?? entries };
    await replaceAndConfirm(this.database, this.key, version, value,
      { key: this.stateKey, expectedRevision: current, checkOnly: true }, ...(extra ? [extra.row] : []));
    return value.entries.map(metadata);
  }
}
