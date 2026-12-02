import { subtractRanges } from '../../shared/lib/time-ranges';
import { join, slice } from './directory-row';
import { trackData, type TrackData, type WorkbenchResponse } from './track-data';
import { retainVisibility } from './unit-visibility';

export function asRow(data: TrackData): WorkbenchResponse['rows'][number] {
  const { subjectId, fromMs, toMs } = data.coverage;
  return {
    subjectId,
    coverage: data.coverage,
    pendingRanges: data.pendingRanges,
    status: { subjectId, fromMs, toMs, buckets: data.bands },
  };
}

/** The request still retries every cold range. Only previously unseen time receives a visual gap. */
export function retainKnownRanges(incoming: TrackData, sources: Iterable<TrackData>): TrackData {
  let gaps = incoming.refreshRanges ?? incoming.pendingRanges ?? [];
  if (!gaps.length) return incoming;
  const { subjectId, fromMs, toMs } = incoming.coverage;

  const pieces: WorkbenchResponse['rows'] = [];
  for (const source of sources) {
    const c = source.coverage;
    if (c.subjectId !== subjectId || c.fromMs >= toMs || c.toMs <= fromMs) continue;
    if (
      !pieces.length &&
      !source.pendingRanges?.length &&
      c.fromMs === fromMs &&
      c.toMs === toMs &&
      gaps.length === 1 &&
      gaps[0].fromMs <= fromMs &&
      gaps[0].toMs >= toMs
    )
      return retainVisibility(source, incoming.coverage.visibleUnitRanges);
    const overlaps = gaps
      .map((g) => ({ fromMs: Math.max(g.fromMs, c.fromMs), toMs: Math.min(g.toMs, c.toMs) }))
      .filter((g) => g.toMs > g.fromMs);
    const usable = subtractRanges(overlaps, source.pendingRanges ?? []);
    if (!usable.length) continue;
    for (const range of usable) pieces.push(slice(asRow(source), range));
    gaps = subtractRanges(gaps, usable);
    if (!gaps.length) break;
  }
  if (!pieces.length) return incoming;
  const fresh = subtractRanges(
    [{ fromMs, toMs }],
    pieces.map((piece) => piece.coverage),
  );
  for (const range of fresh) pieces.push(slice(asRow(incoming), range));
  pieces.sort((a, b) => a.coverage.fromMs - b.coverage.fromMs);
  return trackData(
    retainVisibility(join(pieces, fromMs, toMs), incoming.coverage.visibleUnitRanges),
    true,
  );
}
