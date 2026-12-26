import type { StateDatabase, StateRecord } from "./database.js";
import type { ActiveDeploymentJournal } from "./deployment-journal.js";
import { fail } from "./errors.js";

const KEY = "deployment_cursor";
interface Cursor {
  version: 1;
  id: string | null;
  count: number;
}
const EMPTY: Cursor = Object.freeze({ version: 1, id: null, count: 0 });

function invalid(): never {
  fail(503, "部署进度与恢复记录不匹配，已保留现场", "DEPLOYMENT_CURSOR_INVALID");
}

function check(cursor: Cursor): void {
  if (cursor?.version !== 1 || !Number.isSafeInteger(cursor.count) || cursor.count < 0) invalid();
  if (cursor.count === 0 ? cursor.id !== null : typeof cursor.id !== "string" || !cursor.id) invalid();
}

function unmarked(plan: ActiveDeploymentJournal): string[] {
  const prepared = new Set(plan.rollbackPreparedNodeIds);
  return plan.forwardTargets.map(target => target.node.id).filter(id => !prepared.has(id));
}

/** Modern agents prove whether a switch started with a local marker. Older
 * agents and rule-only RPCs have no marker. Log a small write-ahead cursor
 * for them without rewriting the complete plans and credentials per node. */
export async function prepareDeploymentProgress(database: StateDatabase, plan: ActiveDeploymentJournal) {
  const ids = unmarked(plan);
  if (!ids.length) return;
  const initial = await database.createState(KEY, EMPTY);
  if (!initial) invalid();
  check(initial.value);
  let previous: StateRecord<Cursor> = initial;
  let index = 0;
  const prepared = new Set(plan.rollbackPreparedNodeIds);
  return {
    revision: initial.revision,
    async mark(nodeId: string) {
      if (prepared.has(nodeId)) return;
      if (ids[index] !== nodeId) invalid();
      const next = await database.mutateState<Cursor, void>(KEY, EMPTY, current => {
        check(current);
        if (current.id !== previous.value.id || current.count !== previous.value.count) invalid();
        return { value: { version: 1, id: plan.id, count: index + 1 } };
      });
      if (next.revision !== previous.revision + 1) invalid();
      previous = next;
      index++;
    },
  };
}

export async function rollbackScope(database: StateDatabase, plan: ActiveDeploymentJournal): Promise<Set<string> | undefined> {
  if (plan.rollbackCursorRevision === undefined) return;
  const record = await database.readState<Cursor>(KEY, { waitForWriter: true });
  if (!record) invalid();
  check(record.value);
  const count = record.revision - plan.rollbackCursorRevision;
  const ids = unmarked(plan);
  if (count < 0 || count > ids.length) invalid();
  if (count && (record.value.id !== plan.id || record.value.count !== count)) invalid();
  const scope = new Set([...(plan.rollbackPreparedNodeIds ?? []), ...ids.slice(0, count)]);
  if (plan.pendingRollbackNodeIds?.some(id => !scope.has(id))) invalid();
  return scope;
}
