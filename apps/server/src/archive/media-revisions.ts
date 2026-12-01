/** Recent committed changes only. Missing revisions require a full refresh. */
export interface MediaRevision {
  appended?: boolean;
  subjectId: string;
  fromMs: number | null;
  toMs: number | null;
}
/** A located append can only fill an existing gap. Ordinary backfill on an
 * already occupied date leaves the calendar intact. Empty days are sorted. */
export function fillsEmptyDay(
  days: readonly { fromMs: number; toMs: number }[],
  from: number,
  to: number,
): boolean {
  let lo = 0,
    hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (days[mid].toMs <= from) lo = mid + 1;
    else hi = mid;
  }
  return lo < days.length && days[lo].fromMs < to;
}
export class MediaRevisions {
  private readonly changes = new Map<number, MediaRevision>();
  record(revision: number, change: MediaRevision): void {
    this.changes.set(revision, change);
    if (this.changes.size > 2048) this.changes.delete(this.changes.keys().next().value!);
  }
  between(after: number | undefined, through: number): MediaRevision[] | undefined {
    if (after === undefined || after > through || through - after > this.changes.size) return;
    const changes: MediaRevision[] = [];
    for (let n = after + 1; n <= through; n++) {
      const change = this.changes.get(n);
      if (!change) return;
      changes.push(change);
    }
    return changes;
  }
}
