import type { MediaTimeRange } from '@st-vault/api-schema';
export interface DirectoryQuarter {
  fromMs: number | null;
  toMs: number | null;
  coveredMs: number;
  seen: boolean;
  unread: boolean;
  favorite: boolean;
  seenSpans?: MediaTimeRange[];
  unreadSpans?: MediaTimeRange[];
  favoriteSpans?: MediaTimeRange[];
  publicMs: number;
  privateMs: number;
  offlineMs: number;
}
// PostgreSQL returns JSONB via text. Positional tuples avoid serializing nine
// field names per quarter; a known-empty hour occupies a single empty array.
type MarkOffsets = [number[] | null, number[] | null, number[] | null];
export type StoredQuarter = [
  number,
  number | null,
  number | null,
  number,
  number,
  number,
  number,
  number,
  MarkOffsets?,
];
export const emptyQuarter: DirectoryQuarter = {
  fromMs: null,
  toMs: null,
  coveredMs: 0,
  seen: false,
  unread: false,
  favorite: false,
  publicMs: 0,
  privateMs: 0,
  offlineMs: 0,
};
function expand(offsets: number[], origin: number): MediaTimeRange[] {
  const spans: MediaTimeRange[] = [];
  for (let i = 0; i < offsets.length; i += 2)
    spans.push({ fromMs: origin + offsets[i], toMs: origin + offsets[i + 1] });
  return spans;
}
// The database has already selected at most four real runs per class/quarter.
// Omit offsets for a uniform mark; partial marks store only relative endpoints.
export function markOffsets(spans: MediaTimeRange[] | undefined, lo: number, hi: number): number[] {
  if (!spans) return [];
  let first = 0,
    last = spans.length;
  while (first < last) {
    const mid = (first + last) >>> 1;
    if (spans[mid].toMs <= lo) first = mid + 1;
    else last = mid;
  }
  const out: number[] = [];
  for (let i = first; i < spans.length && spans[i].fromMs < hi; i++) {
    out.push(Math.max(lo, spans[i].fromMs) - lo, Math.min(hi, spans[i].toMs) - lo);
  }
  return out;
}
export function unpack(cells: StoredQuarter[]): DirectoryQuarter[] {
  const result = Array<DirectoryQuarter>(4).fill(emptyQuarter);
  for (const [
    index,
    fromMs,
    toMs,
    coveredMs,
    flags,
    publicMs,
    privateMs,
    offlineMs,
    marks,
  ] of cells)
    result[index] = {
      fromMs,
      toMs,
      coveredMs,
      seen: !!(flags & 1),
      unread: !!(flags & 2),
      favorite: !!(flags & 4),
      ...(marks?.[0] && fromMs !== null ? { seenSpans: expand(marks[0], fromMs) } : {}),
      ...(marks?.[1] && fromMs !== null ? { unreadSpans: expand(marks[1], fromMs) } : {}),
      ...(marks?.[2] && fromMs !== null ? { favoriteSpans: expand(marks[2], fromMs) } : {}),
      publicMs,
      privateMs,
      offlineMs,
    };
  return result;
}

/** A parent is reduced only from published children; no source table is opened.
 * Retain longest real marks, never bridge an unviewed interval or a recording gap. */
export function mergeTiles(children: DirectoryQuarter[]): StoredQuarter[] {
  const occupied = children.filter((c) => c.fromMs !== null && c.toMs !== null);
  const from = occupied.length ? Math.min(...occupied.map((c) => c.fromMs!)) : null;
  const to = occupied.length ? Math.max(...occupied.map((c) => c.toMs!)) : null;
  const sum = (field: 'coveredMs' | 'publicMs' | 'privateMs' | 'offlineMs') =>
    children.reduce((n, c) => n + c[field], 0);
  const result: StoredQuarter = [
    0,
    from,
    to,
    sum('coveredMs'),
    0,
    sum('publicMs'),
    sum('privateMs'),
    sum('offlineMs'),
  ];
  if (from === null && !result[5] && !result[6] && !result[7]) return [];
  const marks: MarkOffsets = [null, null, null];
  for (const [bit, key] of (['seen', 'unread', 'favorite'] as const).entries()) {
    const runs: MediaTimeRange[] = [];
    for (const c of occupied) {
      if (!c[key]) continue;
      for (const span of c[`${key}Spans`] ?? [{ fromMs: c.fromMs!, toMs: c.toMs! }]) {
        const last = runs.at(-1);
        if (last?.toMs === span.fromMs) last.toMs = span.toMs;
        else runs.push({ ...span });
      }
    }
    if (!runs.length) continue;
    result[4] |= 1 << bit;
    if (runs.length === 1 && runs[0].fromMs === from && runs[0].toMs === to) continue;
    const best =
      runs.length <= 4
        ? runs
        : runs
            .sort((a, b) => b.toMs - b.fromMs - (a.toMs - a.fromMs) || a.fromMs - b.fromMs)
            .slice(0, 4)
            .sort((a, b) => a.fromMs - b.fromMs);
    marks[bit] = best.flatMap((r) => [r.fromMs - from!, r.toMs - from!]);
  }
  if (marks.some(Boolean)) result.push(marks);
  return [result];
}
