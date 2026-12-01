// Only the application thread writes. The checkpoint worker reads the same two timestamps.
export class MediaPressure {
  constructor(
    private readonly now: () => number = Date.now,
    readonly state: BigInt64Array = new BigInt64Array(
      new SharedArrayBuffer(2 * BigInt64Array.BYTES_PER_ELEMENT),
    ),
  ) {}

  observeCommit = (elapsedMs: number): void => {
    if (elapsedMs >= 500) Atomics.store(this.state, 0, BigInt(this.now() + 10_000));
  };

  setOldestScreenshot = (createdAtMs: number | null): void => {
    Atomics.store(this.state, 1, createdAtMs === null ? 0n : BigInt(createdAtMs + 5000));
  };

  busy = (): boolean => {
    const now = this.now();
    const queueDeadline = Number(Atomics.load(this.state, 1));
    return now < Number(Atomics.load(this.state, 0)) || (queueDeadline > 0 && now >= queueDeadline);
  };
}
