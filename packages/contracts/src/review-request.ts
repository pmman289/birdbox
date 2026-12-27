/** The controller enforces these lifetimes. Clients use them to show an estimate. */
export const PREVIEW_TTL_MS = 5 * 60_000;
export const BIRD_CONTROL_TTL_MS = 90_000;

/** Correlates a preflight with one browser request, even for consecutive
 * edits of the same object at the same inventory revision. This is not an
 * authorization token. The server independently validates the candidate. */
export const REVIEW_REQUEST_HEADER = "x-birdbox-review-id";

export function isReviewRequest(method: string, path: string): boolean {
  return method === "POST" && path.startsWith("/api/") && path.endsWith("/preview");
}

export function validReviewId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}
