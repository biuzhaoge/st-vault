import { slice, join } from './directory-row';
import {
  DIRECTORY_BLOCK_MS as halfDay,
  type MediaTimeRange,
  type DirectoryStepMs,
} from '@st-vault/api-schema';
import { protectionRanges, subtractRanges } from '../../shared/lib/deletion-projection';
import type { WorkbenchResponse } from './track-data';
import type { readWorkbench } from './workbench-read';

type Row = WorkbenchResponse['rows'][number];
interface Block extends MediaTimeRange {
  id: string;
  width: number;
  row?: Row;
  dirty?: MediaTimeRange[];
  protection?: string;
}
function layout(fromMs: number, toMs: number, buckets: number, stepMs?: DirectoryStepMs) {
  const span = toMs - fromMs,
    width = stepMs ?? span / buckets;
  // DST and folded dates retain one logical block. Local refreshes still use the same resolution.
  return {
    width,
    blockSize: span % halfDay || span > 14 * halfDay || span / buckets !== width ? span : halfDay,
  };
}
function merge(spans: MediaTimeRange[]): MediaTimeRange[] {
  const out: MediaTimeRange[] = [];
  for (const { fromMs, toMs } of spans.sort((a, b) => a.fromMs - b.fromMs)) {
    const last = out.at(-1);
    if (last && last.toMs >= fromMs) last.toMs = Math.max(last.toMs, toMs);
    else out.push({ fromMs, toMs });
  }
  return out;
}

/** One bounded cache per mounted directory. The server returns a whole batch for adjacent misses. */
export class DirectoryBlocks {
  private readonly cache = new Map<string, Block>();
  constructor(
    private readonly fetch: typeof readWorkbench,
    private readonly limit = 256,
  ) {}

  /** A rendered viewport may outlive the LRU used for panning. A local edit should
   * only reread its changed cells even after that lower cache evicts a visible block. */
  restore(row: Row, buckets: number, stepMs?: DirectoryStepMs): void {
    const { subjectId: id, fromMs, toMs } = row.coverage;
    const { width, blockSize } = layout(fromMs, toMs, buckets, stepMs);
    for (let lo = fromMs; lo < toMs; lo += blockSize) {
      const key = `${id}:${lo}:${width}:${blockSize}`;
      if (this.cache.get(key)?.row) continue;
      const block = { id, width, fromMs: lo, toMs: lo + blockSize };
      this.cache.set(key, { ...block, row: slice(row, block) });
    }
    while (this.cache.size > this.limit) this.cache.delete(this.cache.keys().next().value!);
  }
  invalidate(ids?: readonly string[], range?: MediaTimeRange): void {
    const subjects = ids && new Set(ids);
    for (const [key, block] of this.cache) {
      if (subjects && !subjects.has(block.id)) continue;
      if (!range) {
        this.cache.delete(key);
        continue;
      }
      if (range.fromMs >= block.toMs || range.toMs <= block.fromMs) continue;
      if (!block.row) {
        this.cache.delete(key);
        continue;
      }
      const lo =
        block.fromMs + Math.floor((range.fromMs - block.fromMs) / block.width) * block.width;
      const hi = block.fromMs + Math.ceil((range.toMs - block.fromMs) / block.width) * block.width;
      this.cache.set(key, {
        ...block,
        dirty: merge([
          ...(block.dirty ?? []),
          { fromMs: Math.max(block.fromMs, lo), toMs: Math.min(block.toMs, hi) },
        ]),
      });
    }
  }
  async read(
    ids: string[],
    fromMs: number,
    toMs: number,
    buckets: number,
    signal: AbortSignal,
    stepMs?: DirectoryStepMs,
  ): Promise<WorkbenchResponse> {
    const { width, blockSize } = layout(fromMs, toMs, buckets, stepMs);
    const span = toMs - fromMs;
    if (![900000, 3600000, 7200000].includes(width))
      return this.fetch(ids, fromMs, toMs, buckets, signal, true, stepMs);
    const plans = new Map<string, Block[]>();
    const indivisible = new Map<Block, Row>();
    const missing = new Map<string, { from: number; to: number; ids: string[] }>();
    for (const id of ids) {
      const blocks: Block[] = [];
      plans.set(id, blocks);
      const gaps: MediaTimeRange[] = [];
      const protectedWindows = protectionRanges(id);
      for (let lo = fromMs; lo < toMs; lo += blockSize) {
        const key = `${id}:${lo}:${width}:${blockSize}`;
        const cached = this.cache.get(key);
        // Each request owns its replacement. Invalidation may detach it before a late response.
        const block = cached?.row ? { ...cached } : { id, width, fromMs: lo, toMs: lo + blockSize };
        const protectedPart = protectedWindows
          .map((r) => ({
            fromMs: Math.max(r.fromMs, block.fromMs),
            toMs: Math.min(r.toMs, block.toMs),
          }))
          .filter((r) => r.fromMs < r.toMs);
        const protection = protectedPart.map((r) => r.fromMs + ':' + r.toMs).join(',');
        if (block.row && protection !== block.protection)
          block.dirty = merge([...(block.dirty ?? []), ...protectedPart]);
        block.protection = protection;
        gaps.push(
          ...(block.row
            ? [
                ...(block.dirty ?? []),
                ...(block.row.refreshRanges ?? block.row.pendingRanges ?? []),
              ]
            : [block]),
        );
        this.cache.delete(key);
        this.cache.set(key, block);
        blocks.push(block);
      }
      for (const gap of merge(gaps)) {
        const key = `${gap.fromMs}:${gap.toMs}`;
        const run = missing.get(key) ?? { from: gap.fromMs, to: gap.toMs, ids: [] };
        run.ids.push(id);
        missing.set(key, run);
      }
    }
    while (this.cache.size > this.limit) this.cache.delete(this.cache.keys().next().value!);
    for (const run of missing.values()) {
      signal.throwIfAborted();
      const result = await this.fetch(
        run.ids,
        run.from,
        run.to,
        Math.min(buckets, Math.ceil((run.to - run.from) / width)),
        signal,
        true,
        width as DirectoryStepMs,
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
          (blockSize === span ||
            (row.coverage.buckets.every(fits) && row.status.buckets.every(fits)));
        for (const block of plans.get(id)!) {
          const fromMs = Math.max(block.fromMs, run.from),
            toMs = Math.min(block.toMs, run.to);
          if (fromMs >= toMs) continue;
          if (block.row) {
            const update = slice(row, { fromMs, toMs });
            const refresh = update.refreshRanges ?? update.pendingRanges ?? [];
            const cached = subtractRanges(refresh, block.row.pendingRanges ?? []);
            const fresh = subtractRanges([{ fromMs, toMs }], cached);
            const parts = subtractRanges([block], fresh).map((range) => slice(block.row!, range));
            parts.push(...fresh.map((range) => slice(update, range)));
            parts.sort((a, b) => a.coverage.fromMs - b.coverage.fromMs);
            block.row = join(parts, block.fromMs, block.toMs);
            block.dirty = merge([
              ...subtractRanges(block.dirty ?? [], [{ fromMs, toMs }]),
              ...refresh,
            ]);
          } else if (reusable) block.row = slice(row, block);
          else indivisible.set(block, row);
        }
      }
    }
    return {
      rows: ids.map((id) => {
        const pieces = new Set(plans.get(id)!.map((block) => indivisible.get(block) ?? block.row!));
        const row = join([...pieces], fromMs, toMs);
        const stale = plans.get(id)!.flatMap((block) => block.dirty ?? []);
        return stale.length
          ? {
              ...row,
              refreshRanges: merge([...stale, ...(row.refreshRanges ?? row.pendingRanges ?? [])]),
            }
          : row;
      }),
    };
  }
}
