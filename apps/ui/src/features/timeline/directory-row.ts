import type { MediaTimeRange } from '@st-vault/api-schema';
import type { WorkbenchResponse } from './track-data';
import { clipVisibility } from './unit-visibility';
type Row = WorkbenchResponse['rows'][number];
export function slice(row: Row, { fromMs, toMs }: MediaTimeRange): Row {
  if (row.coverage.fromMs === fromMs && row.coverage.toMs === toMs) return row;
  const clip = (spans?: MediaTimeRange[]) =>
    spans
      ?.filter((span) => span.fromMs < toMs && span.toMs > fromMs)
      .map((span) => ({ fromMs: Math.max(fromMs, span.fromMs), toMs: Math.min(toMs, span.toMs) }));
  const slices = <T extends MediaTimeRange>(b: T) => {
    const lo = Math.max(fromMs, b.fromMs),
      hi = Math.min(toMs, b.toMs);
    return lo < hi ? [{ ...b, fromMs: lo, toMs: hi }] : [];
  };
  return {
    subjectId: row.subjectId,
    pendingRanges: clip(row.pendingRanges),
    refreshRanges: clip(row.refreshRanges),
    coverage: {
      ...row.coverage,
      fromMs,
      toMs,
      revisionSpans: row.coverage.revisionSpans?.flatMap(slices),
      visibleUnitRanges: clipVisibility(row.coverage.visibleUnitRanges, { fromMs, toMs }),
      buckets: row.coverage.buckets.flatMap((b) => {
        const [piece] = slices(b);
        if (!piece) return [];
        if (piece.fromMs === b.fromMs && piece.toMs === b.toMs) return [b];
        const first = b.mediaFromMs ?? b.fromMs,
          last = b.mediaToMs ?? b.toMs;
        const lo = Math.max(first, piece.fromMs),
          hi = Math.min(last, piece.toMs);
        if (hi <= lo) return [];
        return [
          {
            ...piece,
            mediaFromMs: lo,
            mediaToMs: hi,
            coveredMs:
              Math.floor((b.coveredMs * (hi - first)) / (last - first)) -
              Math.floor((b.coveredMs * (lo - first)) / (last - first)),
          },
        ];
      }),
      favoriteSpans: clip(row.coverage.favoriteSpans),
      seenSpans: clip(row.coverage.seenSpans),
      unreadSpans: clip(row.coverage.unreadSpans),
      protectedSpans: clip(row.coverage.protectedSpans),
    },
    status: {
      ...row.status,
      fromMs,
      toMs,
      buckets: row.status.buckets.flatMap((b) =>
        slices(b).map((piece) => {
          if (piece.fromMs === b.fromMs && piece.toMs === b.toMs) return b;
          const duration = b.toMs - b.fromMs;
          const durationsMs = { ...b.durationsMs };
          for (const k of Object.keys(durationsMs) as (keyof typeof durationsMs)[]) {
            const ms = durationsMs[k];
            durationsMs[k] =
              Math.floor((ms * (piece.toMs - b.fromMs)) / duration) -
              Math.floor((ms * (piece.fromMs - b.fromMs)) / duration);
          }
          return { ...piece, durationsMs };
        }),
      ),
    },
  };
}
export function join(rows: Row[], fromMs: number, toMs: number): Row {
  const first = rows[0];
  if (rows.length === 1) return first;
  const newest = rows.reduce((a, b) => (a.coverage.revision >= b.coverage.revision ? a : b));
  const revision = Math.min(...rows.map((row) => row.coverage.revision));
  const coverage = {
    ...newest.coverage,
    fromMs,
    toMs,
    revision,
    revisionSpans:
      revision < newest.coverage.revision || rows.some((row) => row.coverage.revisionSpans?.length)
        ? rows.flatMap(
            ({ coverage }) =>
              coverage.revisionSpans ?? [
                {
                  fromMs: coverage.fromMs,
                  toMs: coverage.toMs,
                  revision: coverage.revision,
                },
              ],
          )
        : undefined,
    buckets: rows.flatMap((row) => row.coverage.buckets),
    visibleUnitRanges: rows.some((r) => r.coverage.visibleUnitRanges?.length)
      ? rows.flatMap((r) => r.coverage.visibleUnitRanges ?? [])
      : undefined,
    favoriteSpans: rows.flatMap((row) => row.coverage.favoriteSpans ?? []),
    seenSpans: rows.flatMap((row) => row.coverage.seenSpans ?? []),
    protectedSpans: rows.some((row) => row.coverage.protectedSpans)
      ? rows.flatMap((row) => row.coverage.protectedSpans ?? [])
      : undefined,
    unreadSpans: rows.some((row) => row.coverage.unreadSpans)
      ? rows.flatMap(
          ({ coverage }) =>
            coverage.unreadSpans ??
            coverage.buckets.map((bucket) => ({
              fromMs: bucket.mediaFromMs ?? bucket.fromMs,
              toMs: bucket.mediaToMs ?? bucket.toMs,
            })),
        )
      : undefined,
  };
  return {
    subjectId: first.subjectId,
    refreshRanges: rows.some((r) => r.refreshRanges?.length)
      ? rows.flatMap((r) => r.refreshRanges ?? r.pendingRanges ?? [])
      : undefined,
    pendingRanges: rows.flatMap((row) => row.pendingRanges ?? []),
    coverage,
    status: { ...first.status, fromMs, toMs, buckets: rows.flatMap((row) => row.status.buckets) },
  };
}
