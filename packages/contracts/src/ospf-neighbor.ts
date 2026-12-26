/** BIRD appends the role after a slash (Full/PtP, 2-Way/DROther).
 * Two DROthers on a broadcast network can legitimately remain bidirectional.
 * Do not treat every 2-Way as a fully adjacent peer. */
export function ospfNeighborState(state: string | null | undefined): "full" | "two-way" | "pending" {
  const value = state?.trim() ?? "";
  if (/^full(?:\/|$)/i.test(value)) return "full";
  if (/^(?:2|two)[- ]?way(?:\/(?:drother|other))?$/i.test(value)) return "two-way";
  return "pending";
}

/** The legacy scalar represents the least converged neighbor. Keep BIRD's
 * original spelling so the interface role remains useful to older clients. */
export function representativeOspfState(states: readonly string[]): string | null {
  let representative: string | null = null;
  for (const state of states) {
    const kind = ospfNeighborState(state);
    if (kind === "pending") return state;
    if (!representative || kind === "two-way") representative = state;
  }
  return representative;
}
