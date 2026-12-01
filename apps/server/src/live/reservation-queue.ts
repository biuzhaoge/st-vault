/** Grants run synchronously so a slot is accounted for before the next waiter is checked. */
export class ReservationQueue<T> {
  private readonly pending = new Set<{
    owner: string;
    grant: () => void;
    cancel: () => void;
  }>();

  constructor(
    private readonly available: (owner: string) => boolean,
    private readonly limit: number,
    private readonly cancelled: () => Error,
    private readonly busy: () => Error,
  ) {}

  wait(owner: string, signal: AbortSignal, reserve: () => T): Promise<T> {
    if (signal.aborted) return Promise.reject(this.cancelled());
    if (this.available(owner)) return Promise.resolve(reserve());
    if (this.pending.size >= this.limit) return Promise.reject(this.busy());
    return new Promise((resolve, reject) => {
      const remove = (): void => {
        this.pending.delete(waiter);
        signal.removeEventListener('abort', waiter.cancel);
      };
      const waiter = {
        owner,
        grant: () => {
          remove();
          resolve(reserve());
        },
        cancel: () => {
          remove();
          reject(this.cancelled());
        },
      };
      this.pending.add(waiter);
      signal.addEventListener('abort', waiter.cancel, { once: true });
    });
  }

  released(): void {
    // One account at its own cap cannot block a different account's unused slot.
    for (const waiter of this.pending)
      if (this.available(waiter.owner)) {
        waiter.grant();
        return;
      }
  }

  cancel(owner?: string): void {
    for (const waiter of this.pending)
      if (owner === undefined || waiter.owner === owner) waiter.cancel();
  }
}
