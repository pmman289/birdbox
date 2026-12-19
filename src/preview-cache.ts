import { createHash, randomUUID } from "node:crypto";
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

const PREVIEW_TTL_MS = 5 * 60_000;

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
    this.#entries.set(id, structuredClone(ticket));
    return id;
  }

  get(id: unknown): Ticket<T> | undefined {
    return typeof id === "string" ? this.#entries.get(id) : undefined;
  }

  /** Compare saved state before response redaction. A match only confirms the
   * inventory content, not whether a node is online or which writer saved it. */
  comparison(id: string | undefined, revision: number | null, matches: (ticket: Ticket<T>) => boolean) {
    if (!id) return {};
    const ticket = this.get(id);
    return {
      matchesPreview: ticket
        ? revision !== null && ticket.revision !== null && revision > ticket.revision && matches(ticket)
        : null,
    };
  }
}

export function previewHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
