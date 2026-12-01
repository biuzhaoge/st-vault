import { expect, it, vi } from 'vitest';
import { DirectoryBlocks } from './directory-blocks';
import type { WorkbenchResponse } from './track-data';
import {
  beginDeletionProjection,
  clearDeletionProjections,
} from '../../shared/lib/deletion-projection';

const half = 12 * 3600000;
const width = 900000;
function packet(ids: string[], fromMs: number, toMs: number): WorkbenchResponse {
  return {
    rows: ids.map((subjectId) => {
      const chunks = Array.from({ length: (toMs - fromMs) / half }, (_, i) => fromMs + i * half);
      return {
        subjectId,
        coverage: {
          subjectId,
          fromMs,
          toMs,
          revision: 3,
          unlocatedCount: 0,
          favoriteSpans: [{ fromMs: fromMs + 1, toMs: toMs - 1 }],
          buckets: chunks.map((lo) => ({
            fromMs: lo,
            toMs: lo + width,
            coveredMs: 1,
            segmentCount: 1,
            mediaFromMs: lo + 1,
            mediaToMs: lo + 2,
          })),
        },
        status: {
          subjectId,
          fromMs,
          toMs,
          buckets: chunks.map((lo) => ({
            fromMs: lo,
            toMs: lo + half,
            durationsMs: { UNKNOWN: half - 1, PUBLIC: 1, PRIVATE: 0, OFFLINE: 0 },
          })),
        },
      };
    }),
  };
}
it('reuses only complete matching blocks and preserves short evidence and time-scoped invalidation', async () => {
  const fetch = vi.fn((ids: string[], from: number, to: number) =>
    Promise.resolve(packet(ids, from, to)),
  );
  const blocks = new DirectoryBlocks(fetch);
  const read = (from: number, to: number, ids = ['a', 'b']) =>
    blocks.read(ids, from, to, (to - from) / width, new AbortController().signal);
  await read(0, 2 * half);
  const shifted = await read(half, 3 * half);
  expect(fetch.mock.calls.map(([, from, to]) => [from, to])).toEqual([
    [0, 2 * half],
    [2 * half, 3 * half],
  ]);
  expect(shifted.rows[0].coverage.buckets.map((b) => b.mediaFromMs)).toEqual([
    half + 1,
    2 * half + 1,
  ]);
  expect(shifted.rows[0].coverage.favoriteSpans).toContainEqual({
    fromMs: half,
    toMs: 2 * half - 1,
  });
  expect(shifted.rows[0].status.buckets[0].durationsMs.PUBLIC).toBe(1);
  blocks.invalidate(['b'], { fromMs: half + 1, toMs: half + 2 });
  await read(0, 2 * half);
  expect(fetch.mock.calls.at(-1)).toEqual(expect.arrayContaining([['b'], half, half + width]));
  blocks.invalidate();
  await read(0, 2 * half);
  expect(fetch.mock.calls.at(-1)).toEqual(expect.arrayContaining([['a', 'b'], 0, 2 * half]));
});
it('discards an in-flight cache fill after a matching edit and bounds block retention', async () => {
  let finish!: () => void;
  const fetch = vi.fn((ids: string[], from: number, to: number) =>
    Promise.resolve(packet(ids, from, to)),
  );
  fetch.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return packet(...args);
  });
  const blocks = new DirectoryBlocks(fetch, 2);
  const read = (i: number) =>
    blocks.read(['a'], i * half, (i + 1) * half, half / width, new AbortController().signal);
  const pending = read(0);
  blocks.invalidate(['a']);
  finish();
  await pending;
  for (const i of [0, 1, 2, 0]) await read(i);
  expect(fetch).toHaveBeenCalledTimes(5);
});
it.each(['coverage', 'status'] as const)(
  'retains a server %s bucket crossing a cache boundary once, including next to a reusable block',
  async (kind) => {
    const fetch = vi.fn((ids: string[], from: number, to: number) => {
      const result = packet(ids, from, to);
      if (to - from > half) {
        const row = result.rows[0];
        if (kind === 'coverage')
          row.coverage.buckets = [{ fromMs: from, toMs: to, coveredMs: 2, segmentCount: 2 }];
        else
          row.status.buckets = [
            {
              fromMs: from,
              toMs: to,
              durationsMs: { PRIVATE: 2, PUBLIC: 0, OFFLINE: 0, UNKNOWN: to - from - 2 },
            },
          ];
      }
      return Promise.resolve(result);
    });
    const blocks = new DirectoryBlocks(fetch);
    const read = (lo: number, hi: number) =>
      blocks.read(['a'], lo, hi, (hi - lo) / width, new AbortController().signal);
    await read(0, half);
    const [row] = (await read(0, 3 * half)).rows;
    expect(row[kind].buckets.map((bucket) => [bucket.fromMs, bucket.toMs])).toEqual([
      [0, kind === 'coverage' ? width : half],
      [half, 3 * half],
    ]);
    await read(half, 2 * half);
    expect(fetch).toHaveBeenCalledTimes(3);
  },
);
it('keeps unread media from adjoining blocks and refreshes protected colors only inside a pending unliked deletion', async () => {
  const fetch = vi.fn((ids: string[], from: number, to: number) => {
    const result = packet(ids, from, to);
    if (from === half) {
      const coverage = result.rows[0].coverage;
      coverage.revision = 4;
      coverage.seenSpans = [{ fromMs: half + 1, toMs: half + 3 }];
      coverage.unreadSpans = [{ fromMs: half + 2, toMs: half + 3 }];
      coverage.favoriteSpans = [{ fromMs: half + 1, toMs: half + 2 }];
    }
    return Promise.resolve(result);
  });
  const blocks = new DirectoryBlocks(fetch);
  const read = (lo: number, hi: number) =>
    blocks.read(['a'], lo, hi, (hi - lo) / width, new AbortController().signal);
  await read(0, half);
  const { coverage } = (await read(0, 2 * half)).rows[0];
  expect(coverage.seenSpans).toEqual([{ fromMs: half + 1, toMs: half + 3 }]);
  expect(coverage.revisionSpans).toEqual([
    { fromMs: 0, toMs: half, revision: 3 },
    { fromMs: half, toMs: 2 * half, revision: 4 },
  ]);
  expect(coverage.unreadSpans).toEqual([
    { fromMs: 1, toMs: 2 },
    { fromMs: half + 2, toMs: half + 3 },
  ]);
  expect(coverage.favoriteSpans).toContainEqual({ fromMs: half + 1, toMs: half + 2 });
  beginDeletionProjection(
    'delete',
    'a',
    { kind: 'range', mode: 'unliked', fromMs: 0, toMs: half },
    [{ fromMs: 0, toMs: half }],
    [],
  );
  try {
    await read(0, 2 * half);
    expect(fetch.mock.calls.at(-1)?.slice(0, 3)).toEqual([['a'], 0, half]);
  } finally {
    clearDeletionProjections();
  }
});

it('keeps ready data and retries only the subrange carrying a cold marker', async () => {
  const fetch = vi.fn((ids: string[], from: number, to: number) => {
    const result = packet(ids, from, to);
    if (from === 0) result.rows[0].pendingRanges = [{ fromMs: half, toMs: half + width }];
    return Promise.resolve(result);
  });
  const blocks = new DirectoryBlocks(fetch);
  const read = () =>
    blocks.read(['a'], 0, 2 * half, (2 * half) / width, new AbortController().signal);
  expect((await read()).rows[0].pendingRanges).toEqual([{ fromMs: half, toMs: half + width }]);
  expect((await read()).rows[0].pendingRanges).toEqual([]);
  await read();
  expect(fetch.mock.calls.map(([, from, to]) => [from, to])).toEqual([
    [0, 2 * half],
    [half, half + width],
  ]);
});
it('refreshes a single cell without discarding older evidence or its deletion revision until publication', async () => {
  let stage = 0;
  const fetch = vi.fn((ids: string[], from: number, to: number) => {
    const result = packet(ids, from, to);
    const row = result.rows[0];
    if (stage > 0) {
      row.coverage.revision = 8;
      row.coverage.buckets = [];
      row.status.buckets = [];
      if (stage === 1) row.pendingRanges = [{ fromMs: from, toMs: to }];
    }
    return Promise.resolve(result);
  });
  const blocks = new DirectoryBlocks(fetch);
  const read = () => blocks.read(['a'], 0, half, half / width, new AbortController().signal);
  const first = (await read()).rows[0];
  blocks.invalidate(['a'], { fromMs: 1, toMs: 2 });
  stage = 1;
  const stale = (await read()).rows[0];
  expect(stale.coverage.buckets).toEqual(first.coverage.buckets);
  expect(stale.coverage.revision).toBe(3);
  expect(stale.pendingRanges ?? []).toEqual([]);
  expect(stale.refreshRanges).toEqual([{ fromMs: 0, toMs: width }]);
  stage = 2;
  const fresh = (await read()).rows[0];
  expect(fresh.coverage.buckets).toEqual([]);
  expect(fresh.coverage.revisionSpans).toContainEqual({ fromMs: 0, toMs: width, revision: 8 });
  expect(fresh.refreshRanges ?? []).toEqual([]);
  expect(fetch.mock.calls.map(([, lo, hi]) => [lo, hi])).toEqual([
    [0, half],
    [0, width],
    [0, width],
  ]);
});
