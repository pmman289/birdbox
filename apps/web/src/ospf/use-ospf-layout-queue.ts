import { computed, onScopeDispose, ref, shallowRef } from "vue";

import type { OspfNodePosition } from "./topology-geometry";

export type NodeLayout = Record<string, OspfNodePosition>;
type Pending = Map<string, { position: OspfNodePosition; origin: string | null }>;

interface LayoutOptions {
  available: () => ReadonlySet<string>;
  domain?: () => string | null;
  write: (layout: NodeLayout) => Promise<unknown>;
  report: (message: string) => void;
}

function positions(entries: Pending, available: ReadonlySet<string>): NodeLayout {
  return Object.fromEntries([...entries].filter(([id]) => available.has(id)).map(([id, entry]) => [id, entry.position]));
}

/**
 * The global layout is shared by OSPF domains. Until acknowledged, a card
 * move remembers its origin so deleting that domain cannot replay stale edits.
 * A domain's fallback layout is only read when restoring that specific domain.
 */
export function useOspfLayoutQueue({ available, write, report, domain }: LayoutOptions) {
  const persisted = shallowRef<NodeLayout>({});
  const pending = ref(false);
  const lastError = ref("");
  const queued: Pending = new Map();
  const failed: Pending = new Map();
  const writing: Pending = new Map();
  const removed = new Set<string>();
  const outstanding = ref(0);
  const error = computed(() => outstanding.value ? lastError.value : "");
  let task: Promise<void> | null = null;
  let disposed = false;

  function forget(ids: readonly string[]) {
    if (!ids.length) return;
    const next = { ...persisted.value };
    for (const id of ids) {
      removed.add(id);
      delete next[id];
      for (const entries of [queued, writing, failed]) entries.delete(id);
    }
    persisted.value = next;
    outstanding.value = failed.size;
  }

  function hydrate(layout: NodeLayout, domains: ReadonlySet<string>, nodes?: ReadonlySet<string>) {
    removed.clear();
    persisted.value = layout;
    for (const entries of [queued, writing, failed]) {
      for (const [id, entry] of entries) {
        if ((entry.origin && !domains.has(entry.origin)) || (nodes && !nodes.has(id))) entries.delete(id);
      }
    }
    outstanding.value = failed.size;
  }

  function restore(fallback: NodeLayout = {}): NodeLayout {
    const ids = available();
    const local = Object.fromEntries(Object.entries(fallback).filter(([id]) => !removed.has(id)));
    return {
      ...local, ...persisted.value, ...positions(failed, ids),
      ...positions(writing, ids), ...positions(queued, ids),
    };
  }

  async function drain() {
    while (queued.size && !disposed) {
      const ids = available();
      for (const [id, entry] of queued) if (ids.has(id)) writing.set(id, entry);
      queued.clear();
      if (!writing.size) continue;
      try {
        await write(positions(writing, ids));
        if (disposed) return;
        // Removed nodes are also deleted from the in-flight map. A late
        // response cannot reintroduce one if its identifier is reused.
        persisted.value = { ...persisted.value, ...positions(writing, available()) };
        for (const id of writing.keys()) failed.delete(id);
      } catch (cause) {
        if (disposed) return;
        for (const [id, entry] of writing) {
          if (!queued.has(id) && available().has(id)) failed.set(id, entry);
        }
        lastError.value = cause instanceof Error ? cause.message : "布局保存失败";
        if (failed.size) report(lastError.value);
      } finally {
        writing.clear();
      }
      outstanding.value = failed.size;
    }
  }

  function start() {
    outstanding.value = failed.size;
    if (disposed || task || !queued.size) return;
    pending.value = true;
    task = Promise.resolve().then(drain).finally(() => {
      task = null;
      pending.value = false;
      if (queued.size) start();
    });
  }

  function schedule(layout: NodeLayout): void {
    if (disposed) return;
    const origin = domain?.() ?? null;
    for (const [id, point] of Object.entries(layout)) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      const position = {
        x: Math.round(point.x), y: Math.round(point.y),
        ...(point.locked === undefined ? {} : { locked: point.locked }),
      };
      queued.set(id, { position, origin });
      failed.delete(id);
    }
    start();
  }

  function retry() {
    for (const [id, entry] of failed) if (available().has(id)) queued.set(id, entry);
    failed.clear();
    start();
  }

  async function flush() {
    while (task) await task;
  }

  onScopeDispose(() => {
    disposed = true;
    queued.clear();
    writing.clear();
    failed.clear();
  });

  return { persisted, pending, error, schedule, retry, flush, forget, hydrate, restore };
}
