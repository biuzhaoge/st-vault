import type { MediaTimeRange } from '@st-vault/api-schema';
import type { ArchivePort } from '../ports.js';

export const WORKBENCH_WINDOW_MS = 8 * 86400000;
export const MEDIA_WINDOW_MS = 9 * 86400000;
export const EMPTY_DAY_SETTLE_MS = 60000;
export type CalendarArchive = Pick<ArchivePort, 'emptyRecordingDays'>;

class ArchiveWindowError extends Error {
  readonly statusCode = 400;
  constructor() {
    super('INVALID_TIME_WINDOW');
  }
}

/** Carry rounding across retained ranges and reserve a cell for every later range. */
export function sampleRanges(ranges: MediaTimeRange[], buckets: number) {
  let duration = ranges.reduce((sum, range) => sum + range.toMs - range.fromMs, 0);
  let remaining = Math.max(buckets, ranges.length);
  return ranges.map(({ fromMs, toMs }, index) => {
    const span = toMs - fromMs;
    const count = Math.min(
      span,
      remaining - ranges.length + index + 1,
      Math.max(1, Math.round((remaining * span) / duration)),
    );
    remaining -= count;
    duration -= span;
    return { fromMs, toMs, count };
  });
}

/** A tile budget is measured in whole steps, so the newest tiles survive and the
 * window the caller reads back never reaches into the dropped oldest time. */
export function retainRecent(ranges: MediaTimeRange[], limitMs: number): MediaTimeRange[] {
  const retained: MediaTimeRange[] = [];
  let remaining = limitMs;
  for (const { fromMs, toMs } of [...ranges].sort((a, b) => a.fromMs - b.fromMs).reverse()) {
    if (remaining <= 0) break;
    const first = Math.max(fromMs, toMs - remaining);
    if (first < toMs) retained.push({ fromMs: first, toMs });
    remaining -= toMs - first;
  }
  return retained.reverse();
}

/** A longer UTC window needs server-side proof that it has a bounded amount of visible time. */
export async function archiveWindows(
  archive: CalendarArchive,
  from: number,
  to: number,
  limit = MEDIA_WINDOW_MS,
  signal?: AbortSignal,
): Promise<MediaTimeRange[]> {
  if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to <= from)
    throw new ArchiveWindowError();
  if (to - from <= limit) return [{ fromMs: from, toMs: to }];
  const gaps = (await archive.emptyRecordingDays?.(undefined, signal)) ?? [];
  const retained: MediaTimeRange[] = [];
  let start = from;
  for (const { fromMs, toMs } of gaps) {
    if (toMs <= start) continue;
    if (fromMs >= to) break;
    if (fromMs > start) retained.push({ fromMs: start, toMs: fromMs });
    start = toMs;
  }
  if (start < to) retained.push({ fromMs: start, toMs: to });
  if (retained.reduce((sum, span) => sum + span.toMs - span.fromMs, 0) > limit)
    throw new ArchiveWindowError();
  return retained;
}
