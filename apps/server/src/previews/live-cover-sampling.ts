/** Keep the newest source available to an explicit read while coalescing background downloads. */
export class LiveCoverSampling {
  private readonly windows = new Map<string, number>();
  private readonly deferred = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly now: () => number,
    private readonly sharedClock: boolean,
    private readonly enqueue: (id: string) => void,
  ) {}

  sampled(id: string): void {
    this.windows.set(id, this.now() + 30_000);
    this.deferred.delete(id);
    this.scheduleFallback(30_000);
  }

  defer(id: string, changed: boolean): boolean {
    const until = this.windows.get(id);
    if (until === undefined || this.now() >= until) return false;
    if (changed) this.deferred.add(id);
    return true;
  }

  has(id: string): boolean {
    return this.deferred.has(id);
  }

  get pending(): number {
    return this.deferred.size;
  }

  forget(id: string): void {
    this.windows.delete(id);
    this.deferred.delete(id);
  }

  tick(): void {
    const now = this.now();
    let next = Infinity;
    for (const [id, until] of this.windows) {
      if (now < until) {
        next = Math.min(next, until);
        continue;
      }
      this.windows.delete(id);
      if (this.deferred.delete(id)) this.enqueue(id);
    }
    if (next !== Infinity) this.scheduleFallback(next - now);
  }

  private scheduleFallback(delay: number): void {
    // Standalone preview services without a business clock use one wake for all subjects.
    if (this.sharedClock || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, delay);
    this.timer.unref();
  }

  close(): void {
    clearTimeout(this.timer);
    this.windows.clear();
    this.deferred.clear();
  }
}
