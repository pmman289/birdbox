/** Short-lived secrets should disappear even when the service goes idle.
 * Use a single timer per nonempty cache. Reads never extend a lease. */
export class ExpiringCache<T> {
  readonly #entries = new Map<string, { value: T; expiresAt: number; deadline: number }>();
  #timer?: NodeJS.Timeout;

  constructor(private readonly capacity: number, private readonly ttlMs: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("缓存容量不合法");
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647) throw new RangeError("缓存有效期不合法");
  }

  set(key: string, value: T): void {
    const now = Date.now();
    this.#expire(now);
    this.#entries.delete(key);
    if (this.#entries.size >= this.capacity) this.#entries.delete(this.#entries.keys().next().value!);
    this.#entries.set(key, { value, expiresAt: now + this.ttlMs, deadline: performance.now() + this.ttlMs });
    this.#scheduleExpiry();
  }

  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now() && entry.deadline > performance.now()) return entry.value;
    this.delete(key);
    return undefined;
  }

  delete(key: string): void {
    this.#entries.delete(key);
    if (this.#entries.size === 0 && this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  deleteWhere(matches: (value: T) => boolean): void {
    for (const [key, entry] of this.#entries) {
      if (matches(entry.value)) this.delete(key);
    }
  }

  #expire(now: number): void {
    const monotonic = performance.now();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now || entry.deadline <= monotonic) this.#entries.delete(key);
    }
  }

  #scheduleExpiry(): void {
    if (this.#timer || !this.#entries.size) return;
    const first = this.#entries.values().next().value!;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#expire(Date.now());
      this.#scheduleExpiry();
    }, Math.max(1, Math.min(first.expiresAt - Date.now(), Math.ceil(first.deadline - performance.now())))).unref();
  }
}
