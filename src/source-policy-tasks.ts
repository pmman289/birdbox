import type { Inventory, SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import type { SourcePolicyRuleInstruction as Rule } from "../packages/contracts/src/api.js";
import type { SourcePolicyTaskConfirmation, SourcePolicyTaskReceipt } from "../packages/contracts/src/source-policy-tasks.js";
import { normalizeId, normalizeIPv4, normalizeLabel } from "./bird-normalize-common.js";
import { canonicalIPv4Cidr } from "./bird-source-selectors.js";
import {
  gatewayPriority, ruleKey, SOURCE_POLICY_PRIORITY_MIN, SOURCE_POLICY_PRIORITY_MAX,
  SOURCE_POLICY_TABLE_MIN, SOURCE_POLICY_TABLE_MAX,
} from "./bird-source-policy.js";
import type { StateDatabase, StateReplacement } from "./database.js";
import { fail } from "./errors.js";
import { previewHash } from "./preview-cache.js";
import {
  assertTaskCapacity, mergePolicyHistory, policyTransitions, summarizeTask, type PendingPolicyTask,
} from "./source-policy-history.js";
import { replaceAndConfirm } from "./state-confirmation.js";
import type { InventoryStore } from "./store.js";
import { assertManualReservations, reservedRules } from "./source-policy-reservations.js";

interface Ledger {
  version: 1;
  tasks: PendingPolicyTask[];
}

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Selectors eventually reach a privileged shell script. Validate them again
// after storage and reject the entire damaged document without echoing it.
function validRule(rule: Rule): boolean {
  if (!rule || Object.keys(rule).length !== 7 || !Number.isInteger(rule.priority)
      || normalizeIPv4(rule.egressAddress, "出口地址") !== rule.egressAddress
      || normalizeId(rule.groupId, "出口组 ID") !== rule.groupId) return false;
  if (rule.kind === "gateway") {
    return rule.source === null && rule.destination === rule.egressAddress + "/32"
      && rule.table === 254 && rule.priority === gatewayPriority(rule.egressAddress);
  }
  return rule.kind === "source" && rule.destination === null && canonicalIPv4Cidr(rule.source) === rule.source
    && rule.priority >= SOURCE_POLICY_PRIORITY_MIN && rule.priority <= SOURCE_POLICY_PRIORITY_MAX
    && Number.isInteger(rule.table) && rule.table >= SOURCE_POLICY_TABLE_MIN && rule.table <= SOURCE_POLICY_TABLE_MAX
    && ![253, 254, 255].includes(rule.table);
}

function validTask(task: PendingPolicyTask): boolean {
  return !!task && Object.keys(task).length === 13
    && typeof task.id === "string" && /^task_[0-9a-f]{32}$/.test(task.id)
    && revision(task.taskRevision) && new Date(task.updatedAt).toISOString() === task.updatedAt
    && typeof task.target === "string" && /^[a-f0-9]{64}$/.test(task.target) && typeof task.retired === "boolean"
    && typeof task.targetLabel === "string" && task.targetLabel.length > 0 && task.targetLabel.length <= 400
    && !/[\u0000-\u001f\u007f]/u.test(task.targetLabel)
    && normalizeId(task.resourceId, "映射 ID") === task.resourceId && normalizeId(task.nodeId, "节点 ID") === task.nodeId
    && normalizeLabel(task.resourceLabel, "映射名称") === task.resourceLabel && normalizeLabel(task.nodeName, "节点名称") === task.nodeName
    && (task.management === "local" || task.management === "manual")
    && ["create", "update", "delete"].includes(task.operation)
    && Array.isArray(task.previousRules) && task.previousRules.every(validRule)
    && new Set(task.previousRules.map(ruleKey)).size === task.previousRules.length;
}

function readTasks(value: unknown): PendingPolicyTask[] {
  const ledger = value as Partial<Ledger> | null;
  if (ledger?.version === 1 && Array.isArray(ledger.tasks) && Object.keys(ledger).length === 2) {
    const tasks = ledger.tasks;
    try {
      assertTaskCapacity(tasks);
      const ids = new Set<string>();
      const owners = new Set<string>();
      for (const task of tasks) {
        const owner = task.target + ":" + task.nodeId + ":" + task.resourceId;
        if (!validTask(task) || ids.has(task.id) || (!task.retired && owners.has(owner))) throw new Error();
        ids.add(task.id);
        if (!task.retired) owners.add(owner);
      }
      return tasks;
    } catch {
      // Never expose a malformed selector or treat an unreadable document as empty.
    }
  }
  fail(503, "源地址出口手动任务格式异常，请核对版本和备份", "SOURCE_POLICY_TASKS_INVALID");
}

export interface PreparedPolicyTasks {
  tasks: PendingPolicyTask[];
  /** Pending entries created or amended by this transition, excluding unrelated work. */
  touched?: PendingPolicyTask[];
  change?: StateReplacement;
  stamp?: string;
}

export interface PolicyReview {
  resourceId: string;
  expectedStamp?: string;
}

// Confirmation advances the task row, not the inventory. Only invalidate a
// review when its own pending history changed, never for an unrelated mapping.
function taskStamp(tasks: PendingPolicyTask[], { resourceId, expectedStamp }: PolicyReview): string {
  const stamp = previewHash(tasks.filter(task => task.resourceId === resourceId && !task.retired)
    .map(task => [task.id, task.taskRevision]));
  if (expectedStamp !== undefined && expectedStamp !== stamp) {
    fail(409, "手动任务在预检期间发生变化，请重新预检", "SOURCE_POLICY_PREVIEW_STALE");
  }
  return stamp;
}

export class SourcePolicyTasks {
  private readonly key: string;

  constructor(private readonly database: StateDatabase, private readonly inventoryKey: string) {
    this.key = inventoryKey + "_source_policy_tasks";
  }

  async #read() {
    const record = await this.database.readState<unknown>(this.key);
    return { tasks: record ? readTasks(record.value) : [], revision: record?.revision ?? 0 };
  }

  /** Inventory can be large. Read it once between two task revisions so
   * details never combine a pre-commit mapping with post-commit selectors. */
  async snapshot(store: InventoryStore) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const first = await this.#read();
      const state = await store.read();
      const inventoryRevision = store.revisionOf(state);
      const latest = await this.database.readState(this.key);
      if (inventoryRevision !== null && (latest?.revision ?? 0) === first.revision) {
        return { state, inventoryRevision, tasks: first.tasks };
      }
    }
    fail(409, "手动任务正在更新，请重新读取", "STATE_CONFLICT");
  }

  async assertCurrent(resourceId: string, expectedStamp: string): Promise<void> {
    taskStamp((await this.#read()).tasks, { resourceId, expectedStamp });
  }

  async reservations(state: Inventory, previous: SourcePolicyEgress | null) {
    if (state.nodes.every(node => node.transport === "agent")) return new Map<string, Rule[]>();
    return reservedRules(state, (await this.#read()).tasks, previous);
  }

  async checkKernel(state: Inventory): Promise<void> {
    if (state.nodes.some(node => node.transport !== "agent")) assertManualReservations(state, (await this.#read()).tasks);
  }

  async prepare(before: Inventory, after: Inventory, inventoryRevision: number | null, review?: PolicyReview): Promise<PreparedPolicyTasks | undefined> {
    const nodes = policyTransitions(before, after);
    if (!nodes.length && !review) return;
    if (!revision(inventoryRevision)) fail(409, "无法确认库存版本，请重新预检", "STATE_CONFLICT");
    const { tasks, revision: expectedRevision } = await this.#read();
    const stamp = review && taskStamp(tasks, review);
    const revisions = new Map(tasks.map(task => [task.id, task.taskRevision]));
    const changed = mergePolicyHistory(before, after, inventoryRevision + 1, nodes, tasks);
    assertManualReservations(after, tasks);
    if (!changed) return { tasks, stamp };
    const value: Ledger = { version: 1, tasks };
    const touched = tasks.filter(task => revisions.get(task.id) !== task.taskRevision);
    return { tasks, touched, stamp, change: { key: this.key, expectedRevision, value } };
  }

  async confirm(store: InventoryStore, id: string, body: Partial<SourcePolicyTaskConfirmation>): Promise<SourcePolicyTaskReceipt> {
    const { inventoryRevision, taskRevision } = body;
    if (!revision(inventoryRevision) || !revision(taskRevision)) {
      fail(400, "请提供有效的库存和手动任务版本", "INVALID_TASK_REVISION");
    }
    const { tasks, revision: expected } = await this.#read();
    const index = tasks.findIndex(task => task.id === id);
    if (index === -1 || tasks[index]!.taskRevision !== taskRevision) {
      fail(409, "手动任务已变化或已确认，请刷新后核对", "STATE_CONFLICT");
    }
    const state = await store.read();
    if (store.revisionOf(state) !== inventoryRevision) fail(409, "库存已变化，请刷新任务后核对", "STATE_CONFLICT");
    const summary = summarizeTask(tasks[index]!, state, tasks);
    if (!summary.canConfirm) fail(409, summary.blockedReason!, "SOURCE_POLICY_TARGET_BLOCKED");
    const [removed] = tasks.splice(index, 1);
    if (removed?.retired && !tasks.some(task => task.retired && task.target === removed.target)) {
      // Live tasks at a reused address can just have become executable.
      // A pre-unblock acknowledgement must not dismiss that new plan.
      for (const task of tasks) if (task.target === removed.target) {
        task.taskRevision++;
        task.updatedAt = new Date().toISOString();
      }
    }
    const value: Ledger = { version: 1, tasks };
    await replaceAndConfirm(this.database, this.key, expected, value,
      { key: this.inventoryKey, expectedRevision: inventoryRevision, checkOnly: true });
    return { confirmed: true, taskId: id, inventoryRevision };
  }
}
