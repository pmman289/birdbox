import type { AddressFamily } from "@birdbox/contracts/inventory";
import { computed, onScopeDispose, ref, shallowRef } from "vue";
import { api } from "../shared/api-client";

interface Table {
  nodeId: string;
  family: AddressFamily;
  name: string;
}

export function indexTables(tables: readonly Table[]) {
  const index = { ipv4: new Map<string, Set<string>>(), ipv6: new Map<string, Set<string>>() };
  for (const { nodeId, name, family } of tables) {
    const entries = index[family];
    let nodes = entries.get(name);
    if (!nodes) entries.set(name, nodes = new Set());
    nodes.add(nodeId);
  }
  return index;
}

/** A table available on fewer nodes than requested cannot be common.
 * Membership tests across the remaining tables are bounded by the row count. */
export function commonTables(index: ReturnType<typeof indexTables>, ids: readonly string[]) {
  const targets = [...new Set(ids)];
  function names(family: AddressFamily): string[] {
    const result: string[] = [];
    if (!targets.length) return result;
    for (const [name, nodes] of index[family]) {
      if (nodes.size >= targets.length && targets.every(id => nodes.has(id))) result.push(name);
    }
    return result;
  }
  return { ipv4: names("ipv4"), ipv6: names("ipv6") };
}

/** The catalog is advisory. A failed request never blocks manual entry.
 * Only a new response or a scope change can invalidate the intersection. */
export function useTableCatalog(targets: () => readonly string[]) {
  const index = shallowRef(indexTables([]));
  const suggestions = computed(() => commonTables(index.value, targets()));
  const notice = ref("");
  let active: AbortController | undefined;

  function clear() {
    active?.abort();
    active = undefined;
    index.value = indexTables([]);
    notice.value = "";
  }
  async function load() {
    clear();
    const request = new AbortController();
    active = request;
    try {
      const { tables } = await api<{ tables: Table[] }>("/api/pipes/tables", { signal: request.signal });
      if (active === request) index.value = indexTables(tables);
    } catch {
      if (active === request) notice.value = "路由表目录暂时不可用，可手动填写表名，预检时将验证配置。";
    } finally {
      if (active === request) active = undefined;
    }
  }
  onScopeDispose(clear);
  return { load, clear, suggestions, notice };
}
