import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { PREVIEW_TTL_MS } from "../packages/contracts/src/review-request.js";
import { fail } from "./errors.js";
import { ExpiringCache } from "./expiring-cache.js";

/** Legacy clients may omit a revision. An explicit version must match the
 * snapshot from which both candidate generation and the CAS are derived. */
export function assertInventoryRevision(body: Record<string, unknown>, revision: number | null, label: string): number | null {
  if (body.inventoryRevision !== undefined && (body.inventoryRevision !== revision || !Number.isSafeInteger(revision))) {
    fail(409, `${label} 库存已变化，草稿已保留，请加载最新版本并对比后重新预检`, "STATE_CONFLICT");
  }
  return revision;
}

type Ticket<T> = T & { hash: string; revision: number | null };

/** Successful previews reserve an ID for a short-lived, immutable draft snapshot. */
export class PreviewCache<T extends object> {
  readonly #entries: ExpiringCache<Ticket<T>>;

  constructor(capacity = 200) {
    this.#entries = new ExpiringCache(capacity, PREVIEW_TTL_MS);
  }

  issue(ticket: Ticket<T> | null): string {
    const id = randomUUID();
    // Failed previews retain the API response shape and never evict a usable review.
    if (!ticket) return id;
    this.remember(id, ticket);
    return id;
  }

  /** Associate a credential-free receipt with an existing preview ID. */
  remember(id: string, ticket: Ticket<T>): void {
    this.#entries.set(id, structuredClone(ticket));
  }

  get(id: unknown): Ticket<T> | undefined {
    const ticket = typeof id === "string" ? this.#entries.get(id) : undefined;
    return ticket && structuredClone(ticket);
  }

  active(id: string): boolean {
    return this.#entries.get(id) !== undefined;
  }

  forget(id: string): void {
    this.#entries.delete(id);
  }

  comparison(
    id: string | undefined, revision: number | null,
    matches: (ticket: Ticket<T>) => boolean, owns?: (ticket: Ticket<T>) => boolean,
  ) {
    if (!id) return {};
    const ticket = this.get(id);
    if (!ticket || (owns && !owns(ticket))) return { matchesPreview: null };
    return {
      matchesPreview: revision !== null && ticket.revision !== null && revision > ticket.revision && matches(ticket),
    };
  }
}

// A preview may contain a masked password. The digest returned to a client
// must only be verifiable by this process, like the in-memory ticket itself.
const previewKey = randomBytes(32);

export function previewHash(value: unknown): string {
  return createHmac("sha256", previewKey).update(JSON.stringify(value)).digest("hex");
}

// Layout-only changes never alter a routing configuration. Object insertion
// order may change during an editor round-trip. Ordered protocol lists matter.
function canonicalTopology(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalTopology);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "layout")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonicalTopology(item)]));
}

export function topologyHash(value: unknown): string {
  return previewHash(canonicalTopology(value));
}
