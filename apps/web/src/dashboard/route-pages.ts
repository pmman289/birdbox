import type { RouteDetailsResponse } from "@birdbox/contracts/api";

export const routePageSize = 200;
export const maximumRoutePage = 5000;
const maxPages = 6;
const maximumAgeMs = 15_000;
const maxTextPerPage = 512 * 1024;

type Page = { value: RouteDetailsResponse; time: number };
type Query = Pick<RouteDetailsResponse, "family" | "direction" | "session" | "page">;

export function routeQuery(query: Query): string {
  const { session, family, direction, page } = query;
  return `/api/sessions/${encodeURIComponent(session.id)}/routes?family=${family}&direction=${direction}&page=${page}&pageSize=${routePageSize}`;
}

export function matchesQuery(result: RouteDetailsResponse, query: Query): boolean {
  return result?.session?.id === query.session.id && result.session.protocolName === query.session.protocolName
    && result.direction === query.direction && result.family === query.family && result.page === query.page
    && result.pageSize === routePageSize && typeof result.truncated === "boolean" && Array.isArray(result.routes)
    && result.routes.length <= result.pageSize && result.routes.every(item =>
      typeof item?.prefix === "string" && typeof item.summary === "string" && typeof item.details === "string");
}

/** Neighbouring pages are kept only during this inspection. A force refresh
 * drops all cached offsets, since route insertion can shift every page. */
export class RoutePages {
  readonly #entries = new Map<string, Page>();

  get(path: string, now = Date.now()): RouteDetailsResponse | undefined {
    const page = this.#entries.get(path);
    if (!page) return;
    this.#entries.delete(path);
    if (now < page.time || now - page.time >= maximumAgeMs) return;
    this.#entries.set(path, page);
    return page.value;
  }

  keep(path: string, value: RouteDetailsResponse, now = Date.now()): void {
    this.#entries.delete(path);
    let characters = 0;
    for (const row of value.routes) {
      characters += row.prefix.length + row.details.length + row.summary.length;
      if (characters > maxTextPerPage) return;
    }
    if (this.#entries.size >= maxPages) this.#entries.delete(this.#entries.keys().next().value!);
    this.#entries.set(path, { value, time: now });
  }

  clear(): void {
    this.#entries.clear();
  }
}
