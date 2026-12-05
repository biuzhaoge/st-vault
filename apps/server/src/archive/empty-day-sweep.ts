/**
 * Bookkeeping for one resumable empty-day drain: a drain that stops on its batch
 * budget resumes from a cursor, and must not revalidate ranges it already emptied.
 */
export class EmptyDaySweep {
  private generation = 0;
  private readonly drained = new Set<number>();
  /** Sweep id for this cursor. A zero cursor opens a new sweep and forgets drained ranges. */
  enter(from: number): number {
    if (!from) {
      this.generation++;
      this.drained.clear();
    }
    return this.generation;
  }
  includes(fromMs: number): boolean {
    return this.drained.has(fromMs);
  }
  mark(fromMs: number): void {
    this.drained.add(fromMs);
  }
}
