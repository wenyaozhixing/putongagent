/**
 * Short-lived cache for the expensive runtime summary (health check + model discovery per Runtime).
 *
 * Expiry must not blank the picker. Rebuilding the summary blocks on a per-connection /models probe
 * and can take the full discovery timeout when one endpoint is slow, so an expired value is served
 * as-is while a single background refresh runs; only the very first load, with nothing to show,
 * waits. clear() drops the value and any refresh already in flight, so the next load after the user
 * changed a connection is rebuilt from the new connections.
 */
export class TimedCache<T> {
  private value: T | undefined;
  private storedAt = 0;
  /** Bumped by clear(); a refresh that started before it must not write its result back. */
  private generation = 0;
  private loading: Promise<T> | undefined;

  constructor(private readonly ttlMs: number) {}

  /** The value while it is still fresh; undefined once the TTL has passed. */
  get(): T | undefined {
    return this.value !== undefined && Date.now() - this.storedAt < this.ttlMs ? this.value : undefined;
  }

  /**
   * A fresh value; or the stale one right away while a background refresh runs; or the loaded value
   * when there is nothing to serve yet. Concurrent callers share one refresh.
   */
  async resolve(load: () => Promise<T>): Promise<T> {
    const fresh = this.get();
    if (fresh !== undefined) return fresh;
    const stale = this.value;
    if (stale === undefined) return this.refresh(load);
    void this.refresh(load).catch(() => undefined);
    return stale;
  }

  set(value: T): T {
    this.value = value;
    this.storedAt = Date.now();
    return value;
  }

  /** Drop the value (and any refresh racing with this call), e.g. after the connections changed. */
  clear(): void {
    this.value = undefined;
    this.storedAt = 0;
    this.generation += 1;
    this.loading = undefined;
  }

  private refresh(load: () => Promise<T>): Promise<T> {
    if (this.loading) return this.loading;
    const generation = this.generation;
    const started = load().then((value) => (generation === this.generation ? this.set(value) : value));
    this.loading = started;
    void started.catch(() => undefined).finally(() => { if (this.loading === started) this.loading = undefined; });
    return started;
  }
}
