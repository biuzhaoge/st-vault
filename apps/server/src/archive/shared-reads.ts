/** Concurrent callers of one read share a single query. A flight lives only while it is
 * outstanding, so this merges bursts without becoming a cache that outlives its data. */
export class SharedReads {
  private readonly flights = new Map<string, Promise<unknown>>();
  run<T>(key: string, load: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) return existing as Promise<T>;
    const pending = load().finally(() => {
      if (this.flights.get(key) === pending) this.flights.delete(key);
    });
    this.flights.set(key, pending);
    return pending;
  }
  /** A committed change ends the current generation: the next caller reads afresh,
   * callers already holding a flight keep the snapshot they started with. */
  invalidate(): void {
    this.flights.clear();
  }
}
