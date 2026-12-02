import type { MediaTimeRange } from '@st-vault/api-schema';

export function mergeTimeRanges(ranges: MediaTimeRange[]): MediaTimeRange[] {
  const merged: MediaTimeRange[] = [];
  for (const { fromMs, toMs } of [...ranges].sort((a, b) => a.fromMs - b.fromMs)) {
    if (toMs <= fromMs) continue;
    const last = merged.at(-1);
    if (last && fromMs <= last.toMs) last.toMs = Math.max(last.toMs, toMs);
    else merged.push({ fromMs, toMs });
  }
  return merged;
}
export function subtractRanges<T extends MediaTimeRange>(spans: T[], holes: MediaTimeRange[]): T[] {
  if (!spans.length || !holes.length) return spans;
  const cuts = mergeTimeRanges(holes);
  return spans.flatMap((span) => {
    let lo = 0,
      hi = cuts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cuts[mid].toMs <= span.fromMs) lo = mid + 1;
      else hi = mid;
    }
    if (lo === cuts.length || cuts[lo].fromMs >= span.toMs) return [span];
    const parts: T[] = [];
    let cursor = span.fromMs;
    for (let i = lo; i < cuts.length && cuts[i].fromMs < span.toMs; i++) {
      if (cursor < cuts[i].fromMs) parts.push({ ...span, fromMs: cursor, toMs: cuts[i].fromMs });
      cursor = cuts[i].toMs;
    }
    if (cursor < span.toMs) parts.push({ ...span, fromMs: cursor });
    return parts;
  });
}
