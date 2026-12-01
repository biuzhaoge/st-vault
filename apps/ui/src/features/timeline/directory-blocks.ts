import { DIRECTORY_BLOCK_MS as halfDay, type MediaTimeRange } from '@st-vault/api-schema';
import { protectionSubjects } from '../../shared/lib/deletion-projection';
import type { WorkbenchResponse } from './track-data';
import type { readWorkbench } from './workbench-read';

type Row = WorkbenchResponse['rows'][number];
interface Block extends MediaTimeRange {
  id: string;
  row?: Row;
}
function slice(row: Row, { fromMs, toMs }: MediaTimeRange): Row {
  const clip = (spans?: MediaTimeRange[]) =>
    spans
      ?.filter((span) => span.fromMs < toMs && span.toMs > fromMs)
      .map((span) => ({ fromMs: Math.max(fromMs, span.fromMs), toMs: Math.min(toMs, span.toMs) }));
  const inside = (span: MediaTimeRange) => span.fromMs >= fromMs && span.toMs <= toMs;
  return {
    subjectId: row.subjectId,
    pendingRanges: clip(row.pendingRanges),
    coverage: {
      ...row.coverage,
      fromMs,
      toMs,
      buckets: row.coverage.buckets.filter(inside),
      favoriteSpans: clip(row.coverage.favoriteSpans),
      seenSpans: clip(row.coverage.seenSpans),
      unreadSpans: clip(row.coverage.unreadSpans),
      protectedSpans: clip(row.coverage.protectedSpans),
    },
    status: { ...row.status, fromMs, toMs, buckets: row.status.buckets.filter(inside) },
  };
}
function join(rows: Row[], fromMs: number, toMs: number): Row {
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
      revision < newest.coverage.revision
        ? rows.map(({ coverage }) => ({
            fromMs: coverage.fromMs,
            toMs: coverage.toMs,
            revision: coverage.revision,
          }))
        : undefined,
    buckets: rows.flatMap((row) => row.coverage.buckets),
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
    pendingRanges: rows.flatMap((row) => row.pendingRanges ?? []),
    coverage,
    status: { ...first.status, fromMs, toMs, buckets: rows.flatMap((row) => row.status.buckets) },
  };
}

/** One bounded cache per mounted directory. The server returns a whole batch for adjacent misses. */
export class DirectoryBlocks {
  private readonly cache = new Map<string, Block>();
  constructor(
    private readonly fetch: typeof readWorkbench,
    private readonly limit = 256,
  ) {}

  invalidate(ids?: readonly string[], range?: MediaTimeRange): void {
    const subjects = ids && new Set(ids);
    for (const [key, block] of this.cache)
      if (
        (!subjects || subjects.has(block.id)) &&
        (!range || (range.fromMs < block.toMs && range.toMs > block.fromMs))
      )
        this.cache.delete(key);
  }
  async read(
    ids: string[],
    fromMs: number,
    toMs: number,
    buckets: number,
    signal: AbortSignal,
  ): Promise<WorkbenchResponse> {
    const span = toMs - fromMs,
      width = span / buckets;
    // Calendar gaps and time-zone transitions can make a displayed half-day shorter
    // than a wall-clock block. The archive owns sampling across those boundaries.
    if (
      span % halfDay ||
      span > 14 * halfDay ||
      ![900000, 3600000, 7200000].includes(width) ||
      protectionSubjects(ids).length
    )
      return this.fetch(ids, fromMs, toMs, buckets, signal, true);

    const plans = new Map<string, Block[]>();
    const indivisible = new Map<Block, Row>();
    const missing = new Map<string, { from: number; to: number; ids: string[] }>();
    for (const id of ids) {
      const blocks: Block[] = [];
      plans.set(id, blocks);
      let start = fromMs;
      const queue = (end: number) => {
        if (start >= end) return;
        const key = `${start}:${end}`;
        const run = missing.get(key) ?? { from: start, to: end, ids: [] };
        run.ids.push(id);
        missing.set(key, run);
      };
      for (let lo = fromMs; lo < toMs; lo += halfDay) {
        const key = `${id}:${lo}:${width}`;
        const cached = this.cache.get(key);
        // A placeholder has a single owner. Late responses can populate their own
        // plans but cannot resurrect a block invalidated or replaced during a read.
        const block = cached?.row ? cached : { id, fromMs: lo, toMs: lo + halfDay };
        if (cached?.row) {
          queue(lo);
          start = lo + halfDay;
        }
        this.cache.delete(key);
        this.cache.set(key, block);
        blocks.push(block);
      }
      queue(toMs);
    }
    while (this.cache.size > this.limit) this.cache.delete(this.cache.keys().next().value!);
    for (const run of missing.values()) {
      signal.throwIfAborted();
      const result = await this.fetch(
        run.ids,
        run.from,
        run.to,
        (run.to - run.from) / width,
        signal,
        true,
      );
      signal.throwIfAborted();
      const rows = new Map(result.rows.map((row) => [row.subjectId, row]));
      for (const id of run.ids) {
        const row = rows.get(id);
        if (!row) throw new Error('INCOMPLETE_WORKBENCH_RESPONSE');
        // A merged/nonstandard bucket has no information about how its counts or
        // durations split at a boundary. Keep that response intact for this view.
        const fits = ({ fromMs, toMs }: MediaTimeRange) =>
          fromMs >= run.from &&
          toMs <= run.to &&
          toMs <= run.from + (Math.floor((fromMs - run.from) / halfDay) + 1) * halfDay;
        const reusable =
          row.coverage.fromMs === run.from &&
          row.coverage.toMs === run.to &&
          row.status.fromMs === run.from &&
          row.status.toMs === run.to &&
          row.coverage.buckets.every(fits) &&
          row.status.buckets.every(fits);
        for (const block of plans.get(id)!) {
          if (block.fromMs < run.from || block.toMs > run.to) continue;
          const piece = reusable ? slice(row, block) : row;
          if (reusable && !piece.pendingRanges?.length) block.row = piece;
          else indivisible.set(block, piece);
        }
      }
    }
    return {
      rows: ids.map((id) => {
        const pieces = new Set(plans.get(id)!.map((block) => indivisible.get(block) ?? block.row!));
        return join([...pieces], fromMs, toMs);
      }),
    };
  }
}
