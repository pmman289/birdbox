import { fail, type UnknownRecord } from "./errors.js";
import { assertInventoryRevision, PreviewCache } from "./preview-cache.js";

interface ReviewOptions {
  label: string;
  staleCode: string;
  requireRevision?: boolean;
  /** Static, Pipe and Define clients historically sent only a preview ID. */
  optionalHash?: boolean;
  capacity?: number;
}

/** Each collection has a separate ticket namespace. Small tickets store an
 * ID and digest. Only server-owned data (credentials, IRR snapshots) needs
 * an additional payload to round-trip a redacted preview. */
export class ResourceReviews<T = undefined, Identity = undefined> {
  readonly #tickets: PreviewCache<{ resourceId: string; data: T }>;
  #receipts?: PreviewCache<{ identity: Identity }>;

  constructor(private readonly options: ReviewOptions) {
    this.#tickets = new PreviewCache(options.capacity);
  }

  issue(valid: boolean, resourceId: string, revision: number | null, candidateHash: string, data: T, identity?: Identity) {
    valid = valid && Number.isSafeInteger(revision);
    const previewId = this.#tickets.issue(valid ? { resourceId, revision, hash: candidateHash, data } : null);
    if (valid && identity !== undefined) {
      this.#receipts ??= new PreviewCache(this.options.capacity);
      this.#receipts.remember(previewId, { identity, revision, hash: candidateHash });
    }
    return { valid, previewId, candidateHash, inventoryRevision: revision };
  }

  /** Reconcile a lost response without retaining its credentials. A match
   * confirms the saved content only, even when a different writer saved it. */
  comparison(
    key: string | undefined, revision: number | null,
    matches: (identity: Identity, hash: string) => boolean, owns?: (identity: Identity) => boolean,
  ) {
    if (!key) return {};
    return this.#receipts?.comparison(key, revision,
      ticket => matches(ticket.identity, ticket.hash),
      ticket => !owns || owns(ticket.identity),
    ) ?? { matchesPreview: null };
  }

  /** Old clients can write without a ticket. Once a request supplies any
   * review field, never fall back to that legacy path, even for a partial
   * request. Validate identity before looking up any masked credentials. */
  open(body: UnknownRecord, revision: number | null, targetId?: string) {
    const { label, staleCode, requireRevision, optionalHash } = this.options;
    assertInventoryRevision(body, revision, label);
    if (body.mode !== undefined && body.mode !== "apply") fail(400, `${label} 保存模式不合法`);
    if (body.mode === undefined && body.previewId === undefined && body.candidateHash === undefined) {
      if (targetId && body.id !== undefined && body.id !== targetId) {
        fail(409, `${label} 资源与提交目标不一致`, "STATE_CONFLICT");
      }
      return;
    }
    const stale = (): never => fail(409, `${label} 预检已失效，请重新预检当前草稿`, staleCode);
    const key = body.previewId;
    if (typeof key !== "string") return stale();
    const ticket = this.#tickets.get(key);
    if (!ticket) return stale();
    if (ticket.revision !== revision) fail(409, "库存在预检后已变化，请对比后重新预检", "STATE_CONFLICT");
    if ((requireRevision && body.inventoryRevision !== ticket.revision)
      || ((!optionalHash || body.mode === "apply" || body.candidateHash !== undefined) && body.candidateHash !== ticket.hash)
      || (targetId !== undefined && ticket.resourceId !== targetId)
      || (body.id !== undefined && body.id !== ticket.resourceId)) return stale();

    const assertActive = () => {
      if (!this.#tickets.active(key)) stale();
    };
    return {
      id: ticket.resourceId,
      data: ticket.data,
      assertActive,
      verify: (id: string, hash: string) => {
        if (id !== ticket.resourceId || hash !== ticket.hash) stale();
      },
      // A fully rolled-back attempt can be retried against the original
      // revision. Retire credentials only after a confirmed commit.
      complete: () => this.#tickets.forget(key),
    };
  }
}

export type AcceptedReview = Pick<NonNullable<ReturnType<ResourceReviews["open"]>>, "assertActive" | "complete">;
