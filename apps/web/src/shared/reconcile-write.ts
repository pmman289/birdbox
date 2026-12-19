import { api, ApiError } from "./api-client";

interface Versioned {
  inventoryRevision?: number | null;
  matchesPreview?: boolean | null;
}

export function needsReconciliation(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.unknownOutcome || error.committed);
}

function waitForCommit(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = window.setTimeout(finish, 1500);
    function finish() {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Read only. Stop on expiry, a different committed revision, or editor
 * teardown. Bound the entire reconciliation, including slow network reads. */
export async function readCommittedState<T extends Versioned>(
  previous: number | null | undefined,
  lifetime: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
  matches: (saved: T) => boolean | null | undefined = saved => saved.matchesPreview,
): Promise<T | null> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
  for (let attempt = 0; attempt < 6 && !signal.aborted; attempt += 1) {
    if (attempt > 0) await waitForCommit(signal);
    if (signal.aborted) break;
    try {
      const saved = await read(signal);
      if (signal.aborted) break;
      const match = matches(saved);
      if (match) return saved;
      if (match == null || saved.inventoryRevision !== previous) break;
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) break;
    }
  }
  return null;
}

interface DomainList extends Versioned {
  domains: Array<{ id: string }>;
  drafts?: Record<string, unknown>;
}

export function reconcileDomain<T extends DomainList>(
  path: "/api/ospf" | "/api/ibgp-domains",
  domainId: string,
  previous: number | null | undefined,
  action: { kind: "apply"; previewId?: string } | { kind: "delete" },
  lifetime: AbortSignal,
): Promise<T | null> {
  let query = "";
  if (action.kind === "apply") {
    if (!action.previewId) return Promise.resolve(null);
    query = `?previewId=${encodeURIComponent(action.previewId)}`;
  }
  return readCommittedState<T>(previous, lifetime, signal => api<T>(path + query, { signal }), saved => {
    const exists = saved.domains.some(domain => domain.id === domainId);
    if (action.kind === "delete") return !exists && !Object.hasOwn(saved.drafts ?? {}, domainId);
    return saved.matchesPreview && exists;
  });
}
