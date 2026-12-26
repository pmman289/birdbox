export type ReviewScope = string | readonly string[] | null;

/** "All nodes" also includes future nodes. Never accept an explicit list in
 * place of null, even when every current node is selected. */
export function matchingScope(submitted: readonly string[] | null, received: unknown): boolean {
  if (submitted === null) return received === null;
  if (!Array.isArray(submitted) || !Array.isArray(received) || received.length !== submitted.length) return false;
  const ids = new Set(submitted);
  return ids.size === submitted.length && received.every(id => typeof id === "string" && !!id && ids.delete(id));
}

export function matchesResourceScope(scope: ReviewScope, resource: object): boolean {
  if (typeof scope === "string") return "nodeId" in resource && resource.nodeId === scope;
  return "nodeIds" in resource && matchingScope(scope, resource.nodeIds);
}
