import { computed, reactive, ref, shallowRef, watch } from "vue";
import type {
  CidrDefine, StaticProtocol, StaticRoute, StaticRouteAction, StaticRouteFilter, StaticRouteForwarding,
} from "@birdbox/contracts/inventory";
import { cloneReactive } from "../shared/clone-reactive";
import { isStaticPrefix } from "../shared/resource-list";
import { defineRoute } from "../shared/static-route-sources";

// Matches the controller's per-Static limit for each set of overrides.
export const MAX_STATIC_OVERRIDES = 256;
const PAGE_SIZE = 20;
type RouteMap = Record<string, StaticRoute>;
type DefineState = { id: string; action: StaticRouteAction; rows: RouteMap };
const emptyFilter = (): StaticRouteFilter => ({ operations: [], custom: "" });

function hasFilter(filter: StaticRouteFilter) {
  return filter.operations.length > 0 || Boolean(filter.custom.trim());
}

function inherits(route: StaticRouteForwarding, base: StaticRouteForwarding): boolean {
  if (route.enabled !== base.enabled || route.type !== base.type) return false;
  if (route.type === "recursive") return route.recursiveVia === base.recursiveVia;
  if (route.type !== "via") return true;
  if (route.nextHops.length !== base.nextHops.length) return false;
  return route.nextHops.every((hop, index) => {
    const other = base.nextHops[index]!;
    return (hop.address || null) === (other.address || null) && (hop.interface || null) === (other.interface || null)
      && hop.weight === other.weight && hop.onlink === other.onlink && hop.bfd === other.bfd;
  });
}

function defaultRow(state: DefineState, prefix: string) {
  return defineRoute(prefix, state.id, state.action, emptyFilter());
}

function initialState(id: string, resource?: StaticProtocol): DefineState {
  const state: DefineState = { id, action: cloneReactive(resource?.action ?? "blackhole"), rows: {} };
  if (!resource) return state;
  const actions = resource.routeActions ?? {};
  const filters = resource.routeFilters ?? {};
  const base = defaultRow(state, "");
  for (const prefix of new Set([...Object.keys(actions), ...Object.keys(filters)])) {
    const row = defineRoute(prefix, id, actions[prefix] ?? state.action, filters[prefix] ?? emptyFilter());
    if (!inherits(row, base) || hasFilter(row.filter)) state.rows[prefix] = row;
  }
  return state;
}

function projectOverrides(state: DefineState | null, available: ReadonlySet<string>) {
  const routeActions: StaticProtocol["routeActions"] = {};
  const routeFilters: StaticProtocol["routeFilters"] = {};
  if (!state) return { routeActions, routeFilters };
  const sparse = available.size > MAX_STATIC_OVERRIDES;
  const base = defaultRow(state, "");
  // Stable ordering keeps paging and searching independent from the review.
  const prefixes = sparse ? Object.keys(state.rows).sort() : available;
  for (const prefix of prefixes) {
    const route = state.rows[prefix];
    if (!route || !available.has(prefix)) continue;
    // Keep nested fields reactive until JSON serialization. Unwrapping them
    // here would let a next-hop or attribute edit retain an earlier ticket.
    if (!sparse || !inherits(route, base)) {
      const { type, enabled, nextHops, recursiveVia } = route;
      routeActions[prefix] = { type, enabled, nextHops, recursiveVia };
    }
    if (!sparse || hasFilter(route.filter)) routeFilters[prefix] = route.filter;
  }
  return { routeActions, routeFilters };
}

/** A large IRR source can supply 100,000 exact prefixes. Keep a draft only
 * for the visible page and overrides. Manual routes stay outside this window. */
export function useStaticDefineRoutes(selected: () => CidrDefine | null) {
  const sources = shallowRef(new Map<string, DefineState>());
  const query = ref("");
  const page = ref(1);
  const entries = computed(() => selected()?.entries.filter(isStaticPrefix) ?? []);
  const matchingOnly = computed(() => selected()?.entries.filter(entry => !isStaticPrefix(entry)) ?? []);
  const available = computed(() => new Set(entries.value));
  const large = computed(() => entries.value.length > MAX_STATIC_OVERRIDES);
  const matching = computed(() => {
    const term = query.value.trim().toLowerCase();
    return large.value && term ? entries.value.filter(entry => entry.toLowerCase().includes(term)) : entries.value;
  });
  const pages = computed(() => large.value ? Math.max(1, Math.ceil(matching.value.length / PAGE_SIZE)) : 1);
  const visible = computed(() => {
    if (!large.value) return entries.value;
    const start = (page.value - 1) * PAGE_SIZE;
    return matching.value.slice(start, start + PAGE_SIZE);
  });
  const state = computed(() => {
    const id = selected()?.id;
    if (!id) return null;
    const cache = sources.value;
    const existing = cache.get(id);
    if (existing) return existing;
    const fresh = reactive(initialState(id));
    cache.set(id, fresh);
    return fresh;
  });

  watch(() => selected()?.id, () => { query.value = ""; page.value = 1; }, { flush: "sync" });
  watch(query, () => { page.value = 1; }, { flush: "sync" });
  watch(pages, last => { if (page.value > last) page.value = last; }, { flush: "sync" });
  watch([state, visible], ([source, prefixes]) => {
    if (!source) return;
    const base = defaultRow(source, "");
    const rows: RouteMap = {};
    const visibleSet = new Set(prefixes);
    for (const [prefix, row] of Object.entries(source.rows)) {
      if (visibleSet.has(prefix) || !inherits(row, base) || hasFilter(row.filter)) rows[prefix] = row;
    }
    for (const prefix of prefixes) rows[prefix] ??= defaultRow(source, prefix);
    source.rows = rows;
  }, { immediate: true, flush: "sync" });

  const rows = computed(() => {
    const source = state.value;
    return source ? visible.value.map(prefix => source.rows[prefix]!) : [];
  });
  const overrides = computed(() => projectOverrides(state.value, available.value));
  const action = computed(() => state.value?.action ?? null);

  function reset(resource: StaticProtocol | null) {
    query.value = "";
    page.value = 1;
    const next = new Map<string, DefineState>();
    if (resource?.defineId) next.set(resource.defineId, reactive(initialState(resource.defineId, resource)));
    sources.value = next;
  }

  function replaceVisible(routes: StaticRoute[]) {
    const source = state.value;
    if (source) source.rows = { ...source.rows, ...Object.fromEntries(routes.map(route => [route.prefix, route])) };
  }

  function setForwarding(value: StaticRouteForwarding) {
    const source = state.value;
    if (!source) return;
    const enabled = defaultRow(source, "").enabled;
    source.action = { ...cloneReactive(value), enabled };
    source.rows = Object.fromEntries(Object.entries(source.rows).map(([prefix, route]) => [
      prefix, { ...route, ...cloneReactive(value), enabled: route.enabled },
    ]));
  }

  function clearFilters() {
    const source = state.value;
    if (!source) return;
    source.rows = Object.fromEntries(Object.entries(source.rows).map(([prefix, route]) => [
      prefix, { ...route, filter: emptyFilter() },
    ]));
  }

  return {
    entries, matchingOnly, large, matching, query, page, pages, rows, action, overrides,
    reset, replaceVisible, setForwarding, clearFilters,
  };
}
