import type { CoverageResponse, MediaTimeRange, StatusHistoryBucket } from '@st-vault/api-schema';
import type { DirectoryBatch } from '../ports.js';
import type { readDirectoryTiles } from './directory-hours.js';
import { sampleRanges } from './calendar-window.js';

type Summary = Awaited<ReturnType<typeof readDirectoryTiles>>;
interface Input {
  ids: string[];
  from: number;
  to: number;
  buckets: number;
  ranges: MediaTimeRange[];
}

function append(spans: MediaTimeRange[], fromMs: number, toMs: number) {
  const previous = spans.at(-1);
  if (previous?.toMs === fromMs) previous.toMs = toMs;
  else spans.push({ fromMs, toMs });
}

function clipTone(
  target: MediaTimeRange[],
  spans: MediaTimeRange[] | undefined,
  first: number,
  last: number,
) {
  if (!spans) {
    append(target, first, last);
    return;
  }
  for (const span of spans) {
    const from = Math.max(first, span.fromMs),
      to = Math.min(last, span.toMs);
    if (from < to) append(target, from, to);
  }
}
// Dense color transitions are smaller than the overview can paint. Keep real runs,
// never bridge the intervening unread tail, and bound the response per display cell.
function publishTone(target: MediaTimeRange[], spans: MediaTimeRange[]) {
  const visible =
    spans.length <= 4
      ? spans
      : spans
          .sort((a, b) => b.toMs - b.fromMs - (a.toMs - a.fromMs))
          .slice(0, 4)
          .sort((a, b) => a.fromMs - b.fromMs);
  for (const span of visible) append(target, span.fromMs, span.toMs);
}

function displayCells({ ranges, buckets }: Input): MediaTimeRange[] {
  const cells: MediaTimeRange[] = [];
  for (const r of sampleRanges(ranges, buckets)) {
    const span = r.toMs - r.fromMs,
      count = r.count;
    for (let i = 0; i < count; i++)
      cells.push({
        fromMs: r.fromMs + Math.floor((i * span) / count),
        toMs: r.fromMs + Math.floor(((i + 1) * span) / count),
      });
  }
  return cells;
}

/** Directory cells represent display density only. Selections resolve their real bounds separately. */
export function buildDirectoryOverview(
  input: Input,
  summary: Summary,
  now = Date.now(),
): DirectoryBatch {
  const cells = displayCells(input);
  const bySubject = new Map(summary.subjects.map((s) => [s.id, s]));
  const step = summary.stepMs;
  const tiles = new Map(summary.tiles.map((t) => [t.subject + '/' + t.start, t.cell]));
  const dirty = new Map(summary.pending.map((t) => [t.subject + '/' + t.start, !!t.published]));
  const rows = input.ids.map((subjectId) => {
    const subject = bySubject.get(subjectId);
    if (!subject) throw new Error('SUBJECT_NOT_FOUND');
    const seenSpans: MediaTimeRange[] = [],
      unreadSpans: MediaTimeRange[] = [],
      favoriteSpans: MediaTimeRange[] = [],
      pendingRanges: MediaTimeRange[] = [],
      refreshRanges: MediaTimeRange[] = [];
    let hasStale = false;
    const coverage: CoverageResponse = {
      subjectId,
      fromMs: input.from,
      toMs: input.to,
      revision: summary.revision,
      unlocatedCount: subject.unlocatedCount,
      buckets: [],
      ...(subject.visibleUnitRanges && { visibleUnitRanges: subject.visibleUnitRanges }),
    };
    const status = {
      subjectId,
      fromMs: input.from,
      toMs: input.to,
      buckets: [] as StatusHistoryBucket[],
    };
    for (const cell of cells) {
      let from = cell.fromMs;
      while (from < cell.toMs) {
        const start = Math.floor(from / step) * step;
        const key = subjectId + '/' + start;
        const needsRefresh = dirty.has(key);
        const published = !needsRefresh || dirty.get(key) === true;
        let to = Math.min(cell.toMs, start + step);
        while (to < cell.toMs) {
          const next = subjectId + '/' + to;
          if (dirty.has(next) !== needsRefresh || (needsRefresh && dirty.get(next) !== published))
            break;
          to = Math.min(cell.toMs, to + step);
        }
        if (needsRefresh) {
          append(refreshRanges, from, to);
          if (published) hasStale = true;
          else append(pendingRanges, from, to);
        }
        // A dirty tile may carry its last published data while a replacement is built.
        if (published) {
          let mediaFromMs = Infinity,
            mediaToMs = -Infinity,
            coveredMs = 0;
          const seen: MediaTimeRange[] = [],
            unread: MediaTimeRange[] = [],
            favorite: MediaTimeRange[] = [];
          const durationsMs = { PUBLIC: 0, PRIVATE: 0, OFFLINE: 0, UNKNOWN: to - from };
          for (let edge = from; edge < to;) {
            const start = Math.floor(edge / step) * step;
            const end = Math.min(to, start + step);
            const q = tiles.get(subjectId + '/' + start);
            if (q) {
              const observed = Math.max(0, Math.min(end, now) - edge);
              // Round cumulative categories so a one-millisecond slice never totals more than its width.
              const scale = (ms: number) => Math.floor((ms * observed) / step);
              const publicMs = scale(q.publicMs),
                liveMs = scale(q.publicMs + q.privateMs),
                privateMs = liveMs - publicMs,
                offlineMs = scale(q.publicMs + q.privateMs + q.offlineMs) - liveMs;
              durationsMs.PUBLIC += publicMs;
              durationsMs.PRIVATE += privateMs;
              durationsMs.OFFLINE += offlineMs;
              durationsMs.UNKNOWN -= publicMs + privateMs + offlineMs;
              if (q.fromMs !== null && q.toMs !== null) {
                const first = Math.max(edge, q.fromMs),
                  last = Math.min(end, q.toMs);
                if (first < last) {
                  coveredMs += Math.min(last - first, q.coveredMs);
                  mediaFromMs = Math.min(mediaFromMs, first);
                  mediaToMs = Math.max(mediaToMs, last);
                  if (q.seen) clipTone(seen, q.seenSpans, first, last);
                  if (q.unread) clipTone(unread, q.unreadSpans, first, last);
                  if (q.favorite) clipTone(favorite, q.favoriteSpans, first, last);
                }
              }
            }
            edge = end;
          }
          if (coveredMs)
            coverage.buckets.push({
              fromMs: from,
              toMs: to,
              coveredMs,
              mediaFromMs,
              mediaToMs,
              segmentCount: 1,
            });
          publishTone(seenSpans, seen);
          publishTone(unreadSpans, unread);
          publishTone(favoriteSpans, favorite);
          status.buckets.push({ fromMs: from, toMs: to, durationsMs });
        }
        from = to;
      }
    }
    if (seenSpans.length) {
      coverage.seenSpans = seenSpans;
      coverage.unreadSpans = unreadSpans;
    }
    if (favoriteSpans.length) coverage.favoriteSpans = favoriteSpans;
    // The store does not promise a content revision for the retained stale payload.
    if (hasStale) coverage.revision = 0;
    return {
      subjectId,
      coverage,
      status,
      ...(pendingRanges.length ? { pendingRanges } : {}),
      ...(hasStale ? { refreshRanges } : {}),
    };
  });
  return {
    rows,
    tileRows: summary.sqlRows,
    occupiedTiles: summary.tiles.length,
    pendingTiles: summary.pending.length,
    stepMs: step,
  };
}
