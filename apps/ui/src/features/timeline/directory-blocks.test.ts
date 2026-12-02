import { expect, it, vi } from 'vitest';
import { DirectoryBlocks } from './directory-blocks';
import type { WorkbenchResponse } from './track-data';
import {
  beginDeletionProjection,
  clearDeletionProjections,
} from '../../shared/lib/deletion-projection';

const day = 24 * 3600000;
const width = 900000;
function packet(ids: string[], fromMs: number, toMs: number): WorkbenchResponse {
  return {
    rows: ids.map((subjectId) => {
      const chunks = Array.from({ length: (toMs - fromMs) / day }, (_, i) => fromMs + i * day);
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
            toMs: lo + day,
            durationsMs: { UNKNOWN: day - 1, PUBLIC: 1, PRIVATE: 0, OFFLINE: 0 },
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
  await read(0, 2 * day);
  const shifted = await read(day, 3 * day);
  expect(fetch.mock.calls.map(([, from, to]) => [from, to])).toEqual([
    [0, 2 * day],
    [2 * day, 3 * day],
  ]);
  expect(shifted.rows[0].coverage.buckets.map((b) => b.mediaFromMs)).toEqual([
    day + 1,
    2 * day + 1,
  ]);
  expect(shifted.rows[0].coverage.favoriteSpans).toContainEqual({
    fromMs: day,
    toMs: 2 * day - 1,
  });
  expect(shifted.rows[0].status.buckets[0].durationsMs.PUBLIC).toBe(1);
  blocks.invalidate(['b'], { fromMs: day + 1, toMs: day + 2 });
  await read(0, 2 * day);
  expect(fetch.mock.calls.at(-1)).toEqual(expect.arrayContaining([['b'], day, day + width]));
  blocks.invalidate();
  await read(0, 2 * day);
  expect(fetch.mock.calls.at(-1)).toEqual(expect.arrayContaining([['a', 'b'], 0, 2 * day]));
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
    blocks.read(['a'], i * day, (i + 1) * day, day / width, new AbortController().signal);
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
      if (to - from > day) {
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
    await read(0, day);
    const [row] = (await read(0, 3 * day)).rows;
    expect(row[kind].buckets.map((bucket) => [bucket.fromMs, bucket.toMs])).toEqual([
      [0, kind === 'coverage' ? width : day],
      [day, 3 * day],
    ]);
    await read(day, 2 * day);
    expect(fetch).toHaveBeenCalledTimes(3);
  },
);
it('keeps unread media from adjoining blocks and refreshes protected colors only inside a pending unliked deletion', async () => {
  const fetch = vi.fn((ids: string[], from: number, to: number) => {
    const result = packet(ids, from, to);
    if (from === day) {
      const coverage = result.rows[0].coverage;
      coverage.revision = 4;
      coverage.seenSpans = [{ fromMs: day + 1, toMs: day + 3 }];
      coverage.unreadSpans = [{ fromMs: day + 2, toMs: day + 3 }];
      coverage.favoriteSpans = [{ fromMs: day + 1, toMs: day + 2 }];
    }
    return Promise.resolve(result);
  });
  const blocks = new DirectoryBlocks(fetch);
  const read = (lo: number, hi: number) =>
    blocks.read(['a'], lo, hi, (hi - lo) / width, new AbortController().signal);
  await read(0, day);
  const { coverage } = (await read(0, 2 * day)).rows[0];
  expect(coverage.seenSpans).toEqual([{ fromMs: day + 1, toMs: day + 3 }]);
  expect(coverage.revisionSpans).toEqual([
    { fromMs: 0, toMs: day, revision: 3 },
    { fromMs: day, toMs: 2 * day, revision: 4 },
  ]);
  expect(coverage.unreadSpans).toEqual([
    { fromMs: 1, toMs: 2 },
    { fromMs: day + 2, toMs: day + 3 },
  ]);
  expect(coverage.favoriteSpans).toContainEqual({ fromMs: day + 1, toMs: day + 2 });
  beginDeletionProjection(
    'delete',
    'a',
    { kind: 'range', mode: 'unliked', fromMs: 0, toMs: day },
    [{ fromMs: 0, toMs: day }],
    [],
  );
  try {
    await read(0, 2 * day);
    expect(fetch.mock.calls.at(-1)?.slice(0, 3)).toEqual([['a'], 0, day]);
  } finally {
    clearDeletionProjections();
  }
});

it('keeps ready data and retries only the subrange carrying a cold marker', async () => {
  const fetch = vi.fn((ids: string[], from: number, to: number) => {
    const result = packet(ids, from, to);
    if (from === 0) result.rows[0].pendingRanges = [{ fromMs: day, toMs: day + width }];
    return Promise.resolve(result);
  });
  const blocks = new DirectoryBlocks(fetch);
  const read = () =>
    blocks.read(['a'], 0, 2 * day, (2 * day) / width, new AbortController().signal);
  expect((await read()).rows[0].pendingRanges).toEqual([{ fromMs: day, toMs: day + width }]);
  expect((await read()).rows[0].pendingRanges).toEqual([]);
  await read();
  expect(fetch.mock.calls.map(([, from, to]) => [from, to])).toEqual([
    [0, 2 * day],
    [day, day + width],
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
  const read = () => blocks.read(['a'], 0, day, day / width, new AbortController().signal);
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
    [0, day],
    [0, width],
    [0, width],
  ]);
});
it('carries fresh deletion evidence beside retained summary data only over the confirmed slice', async () => {
  const changed = { fromMs: width, toMs: 2 * width };
  const observation = { ...changed, revision: 8, spans: [{ fromMs: width + 1, toMs: width + 2 }] };
  let stale = false;
  const blocks = new DirectoryBlocks((ids, from, to) => {
    const result = packet(ids, from, to);
    if (stale) {
      const row = result.rows[0];
      row.pendingRanges = [changed];
      row.coverage.visibleUnitRanges = [observation];
    }
    return Promise.resolve(result);
  });
  const read = () => blocks.read(['a'], 0, day, day / width, new AbortController().signal);
  await read();
  stale = true;
  blocks.invalidate(['a'], changed);
  const row = (await read()).rows[0];
  expect(row.coverage.visibleUnitRanges).toEqual([observation]);
  expect(row.coverage.buckets[0].mediaFromMs).toBe(1);
});
