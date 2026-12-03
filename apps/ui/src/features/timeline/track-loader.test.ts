import { ApiError, ReadRetryError } from '../../shared/lib/api';
import { expect, it, vi } from 'vitest';
import type { TrackData } from './TimelineBands';
import { TrackLoader, type TrackPlan } from './track-loader';
const plan = (visible: string[], fromMs = 0, toMs = 1000): TrackPlan => ({
  visible,
  fromMs,
  toMs,
  buckets: 60,
  revision: 1,
});
const row = (id: string, fromMs = 0, toMs = 1000): TrackData => ({
  coverage: {
    subjectId: id,
    fromMs,
    toMs,
    revision: 1,
    unlocatedCount: 0,
    buckets: [],
  },
  bands: [],
});
const tick = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
it('keeps overlapping data available without marking an expanded viewport ready', async () => {
  const loader = new TrackLoader(
    (ids, p) =>
      Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
    vi.fn(),
  );
  try {
    loader.update(plan(['a'], 1000, 2000));
    await tick();
    for (const [from, to] of [
      [0, 2000],
      [1000, 3000],
      [0, 3000],
    ]) {
      expect(loader.get('a', from, to)).toEqual(row('a', 1000, 2000));
      expect(loader.getVisible(['a'], from, to, 60).has('a')).toBe(false);
    }
    expect(loader.getVisible(['a'], 1200, 1800, 60).get('a')?.data).toBeDefined();
    loader.update(plan(['a'], 0, 3000));
    await tick();
    expect(loader.getVisible(['a'], 0, 3000, 60).get('a')?.data).toEqual(row('a', 0, 3000));
  } finally {
    loader.close();
  }
});
it('suspends active background reads while retaining ready rows for the next foreground plan', async () => {
  const signals: AbortSignal[] = [];
  const loader = new TrackLoader(async (ids, p, signal) => {
    signals.push(signal);
    if (signals.length === 2) {
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        }),
      );
    }
    return ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }));
  }, vi.fn());
  try {
    loader.update(plan(['ready']));
    await tick();
    loader.update(plan(['ready', 'cold']));
    await tick();
    loader.suspend();
    await tick();
    expect(signals[1].aborted).toBe(true);
    expect(loader.get('ready', 0, 1000)).toBeDefined();
    loader.update(plan(['ready', 'cold']));
    await tick();
    expect(signals).toHaveLength(3);
    expect(loader.get('cold', 0, 1000)).toBeDefined();
  } finally {
    loader.close();
  }
});
it('holds reads during fast scroll, keeps loaded data and resumes with the latest visible rows', async () => {
  const signals: AbortSignal[] = [];
  const fetch = vi.fn(async (ids: string[], p: TrackPlan, signal: AbortSignal) => {
    signals.push(signal);
    if (ids.includes('passing'))
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        }),
      );
    return ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }));
  });
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['cached']));
    await tick();
    loader.update(plan(['passing']));
    loader.pause();
    loader.update({ ...plan(['skipped']), paused: true });
    loader.invalidate(['cached']);
    loader.update({ ...plan(['destination']), paused: true });
    await tick();
    expect(signals[1].aborted).toBe(true);
    expect(loader.get('cached', 0, 1000)).toBeDefined();
    expect(loader.failed('passing')).toBe(false);
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['cached'], ['passing']]);
    loader.update(plan(['destination']));
    await tick();
    loader.update(plan(['destination', 'cached']));
    await tick();
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([
      ['cached'],
      ['passing'],
      ['destination'],
      ['cached'],
    ]);
  } finally {
    loader.close();
  }
});
it('reloads only changed rows, including an invalidation during an older batch', async () => {
  let release!: () => void;
  const fetch = vi.fn(async (ids: string[]) => {
    if (fetch.mock.calls.length === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return ids.map((id) => ({ subjectId: id, data: row(id) }));
  });
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a', 'b']));
    loader.invalidate(['b', 'offscreen']);
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['a', 'b']]);
    release();
    await tick();
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['a', 'b'], ['b']]);
    expect(loader.get('a', 0, 1000)).toBeDefined();
    expect(loader.get('b', 0, 1000)).toBeDefined();
    loader.invalidate(['offscreen']);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    release();
    loader.close();
  }
});
it('refreshes a previously cached row when it returns to the visible plan', async () => {
  const fetch = vi.fn((ids: string[]) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id) }))),
  );
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    loader.update(plan(['b']));
    await tick();
    loader.invalidate(['a']);
    expect(fetch).toHaveBeenCalledTimes(2);
    loader.update(plan(['a']));
    await tick();
    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['a'], ['b'], ['a']]);
  } finally {
    loader.close();
  }
});
it.each([
  ['success', 2],
  ['success', 3],
  ['failure', 2],
  ['failure', 3],
] as const)(
  'coalesces revisions after an in-flight %s and respects transport backoff through revision %s',
  async (outcome, revision) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let finishOld: (() => void) | undefined;
    const fetch = vi.fn(async (ids: string[], p: TrackPlan) => {
      if (p.revision === 1) {
        await new Promise<void>((resolve) => {
          finishOld = resolve;
        });
        if (outcome === 'failure') throw new ApiError('old_failure', 503);
      } else if (fetch.mock.calls.length === 2) {
        throw new ApiError('new_failure', 503, undefined, 60000);
      }
      return ids.map((id) => ({ subjectId: id, data: row(id) }));
    });
    const loader = new TrackLoader(fetch, vi.fn());
    try {
      loader.update(plan(['a']));
      await tick();
      loader.update({ ...plan(['a']), revision: 2 });
      await tick();
      expect(fetch).toHaveBeenCalledTimes(1);
      if (revision === 3) loader.update({ ...plan(['a']), revision });
      finishOld!();
      await tick();
      if (outcome === 'failure') {
        expect(fetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3000);
      }
      expect(loader.failed('a')).toBe(true);
      await vi.advanceTimersByTimeAsync(59999);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[2][1].revision).toBe(revision);
      expect(loader.failed('a')).toBe(false);
    } finally {
      loader.close();
      warning.mockRestore();
      vi.useRealTimers();
    }
  },
);
it('loads newly visible rows while a still useful old batch is waiting', async () => {
  let finish: (() => void) | undefined;
  const queries: string[][] = [],
    signals: AbortSignal[] = [];
  const loader = new TrackLoader(async (ids, p, signal) => {
    queries.push(ids);
    signals.push(signal);
    if (ids.includes('a'))
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }));
  }, vi.fn());
  loader.update(plan(['a']));
  await tick();
  loader.update(plan(['a', 'b', 'c']));
  await tick();
  expect(loader.get('b', 0, 1000)).toBeDefined();
  expect(signals[0].aborted).toBe(false);
  finish!();
  await tick();
  loader.close();
});
it('lets ready rows pass a failed row, including when its error is retried later', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const loader = new TrackLoader(
    ([id]) =>
      id === 'upper'
        ? Promise.reject(new ApiError('unavailable', 503))
        : Promise.resolve([{ subjectId: id, data: row(id) }]),
    vi.fn(),
    64,
    { batchSize: 1 },
  );
  try {
    loader.update(plan(['upper', 'lower']));
    await tick();
    const visible = loader.getVisible(['upper', 'lower'], 0, 1000, 60);
    expect(visible.get('upper')?.failed).toBe(true);
    expect(visible.get('lower')?.data).toEqual(row('lower'));
  } finally {
    loader.close();
    warning.mockRestore();
  }
});
it('lets completed rows past a stalled first wave immediately', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const changed = vi.fn();
  const loader = new TrackLoader(
    async ([id]) => {
      if (id === 'upper')
        await new Promise<void>((done) => {
          finish = done;
        });
      return [{ subjectId: id, data: row(id) }];
    },
    changed,
    64,
    { batchSize: 1 },
  );
  try {
    const ids = ['upper', 'below'];
    loader.update(plan(ids));
    await tick();
    expect(loader.getVisible(ids, 0, 1000, 60).get('below')?.data).toEqual(row('below'));
  } finally {
    finish();
    loader.close();
    vi.useRealTimers();
  }
});
it('batches a viewport and only polls the rows with cold hours', async () => {
  vi.useFakeTimers();
  const visible = Array.from({ length: 30 }, (_, i) => String(i));
  const fetch = vi.fn((ids: string[]) =>
    Promise.resolve(
      ids.map((id) => ({
        subjectId: id,
        data: {
          ...row(id),
          pendingRanges:
            id === '0' && fetch.mock.calls.length <= 2 ? [{ fromMs: 0, toMs: 500 }] : [],
        },
      })),
    ),
  );
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(visible));
    await tick();
    expect(fetch.mock.calls.map(([ids]) => ids.length)).toEqual([24, 6]);
    expect(loader.getVisible(visible, 0, 1000, 60).size).toBe(30);
    expect(loader.get('0', 0, 1000)?.pendingRanges).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(299);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch.mock.calls[2][0]).toEqual(['0']);
    expect(loader.get('0', 0, 1000)?.pendingRanges).toEqual([]);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    loader.close();
    vi.useRealTimers();
  }
});
it('does not let render-only cache reads change eviction ownership', async () => {
  const loader = new TrackLoader(
    (ids, p) =>
      Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
    vi.fn(),
    2,
  );
  try {
    loader.update(plan(['a', 'b']));
    await tick();
    for (let i = 0; i < 20; i++) expect(loader.get('a', 0, 1000)).toBeDefined();
    loader.update(plan(['c']));
    await tick();
    expect(loader.get('a', 0, 1000)).toBeUndefined();
    expect(loader.get('b', 0, 1000)).toBeDefined();
    expect(loader.get('c', 0, 1000)).toBeDefined();
  } finally {
    loader.close();
  }
});
it('refreshes the latest revision once after the shared read finishes', async () => {
  let oldDone: (() => void) | undefined;
  const loader = new TrackLoader(async (ids, p) => {
    if (p.revision === 1)
      await new Promise<void>((resolve) => {
        oldDone = resolve;
      });
    return ids.map((id) => ({
      subjectId: id,
      data: { ...row(id), coverage: { ...row(id).coverage, revision: p.revision } },
    }));
  }, vi.fn());
  loader.update(plan(['a']));
  await tick();
  loader.update({ ...plan(['a']), revision: 2 });
  await tick();
  expect(loader.get('a', 0, 1000)).toBeUndefined();
  oldDone!();
  await tick();
  expect(loader.get('a', 0, 1000)?.coverage.revision).toBe(2);
  loader.close();
});
it('retains bounded independent windows for immediate back navigation', async () => {
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
  );
  const loader = new TrackLoader(fetch, vi.fn());
  loader.update(plan(['a']));
  await tick();
  loader.update(plan(['a'], 1000, 2000));
  await tick();
  expect(loader.get('a', 0, 1000)?.coverage.fromMs).toBe(0);
  loader.update(plan(['a']));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(loader.get('a', 0, 1000)?.coverage.toMs).toBe(1000);
  loader.close();
});
it('cancels entirely offscreen batches so the latest viewport can load next', async () => {
  const signals: AbortSignal[] = [],
    queries: string[][] = [];
  const loader = new TrackLoader(async (ids, p, signal) => {
    signals.push(signal);
    queries.push(ids);
    if (queries.length === 1)
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        }),
      );
    return ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }));
  }, vi.fn());
  loader.update(plan(['a']));
  await tick();
  loader.update(plan(['z']));
  await tick();
  expect(signals[0].aborted).toBe(true);
  expect(queries).toEqual([['a'], ['z']]);
  expect(loader.get('z', 0, 1000)).toBeDefined();
  expect(loader.failed('a')).toBe(false);
  loader.close();
});
it('bounds row-window retention and never cycles over rows beyond its capacity', async () => {
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
  );
  const loader = new TrackLoader(fetch, vi.fn(), 2);
  for (let i = 0; i < 3; i++) {
    loader.update(plan(['a'], i * 1000, (i + 1) * 1000));
    await tick();
  }
  expect(loader.get('a', 0, 1000)).toBeUndefined();
  expect(loader.get('a', 1000, 2000)).toBeDefined();
  loader.update(plan(['a', 'b', 'c'], 3000, 4000));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(loader.get('b', 3000, 4000)).toBeDefined();
  expect(loader.get('c', 3000, 4000)).toBeUndefined();
  loader.close();
});
it('keeps the useful in-flight batch while starting newly visible rows in a free slot', async () => {
  const release: (() => void)[] = [],
    queries: string[][] = [];
  const loader = new TrackLoader(async (ids, p) => {
    queries.push(ids);
    await new Promise<void>((resolve) => release.push(resolve));
    return ids.map((id) => ({
      subjectId: id,
      data: row(id, p.fromMs, p.toMs),
    }));
  }, vi.fn());
  loader.update(plan(['a']));
  await tick();
  expect(queries).toEqual([['a']]);
  loader.update(plan(['a', 'b', 'c']));
  await tick();
  expect(queries).toEqual([['a'], ['b', 'c']]);
  release.shift()!();
  await tick();
  expect(queries[1]).toEqual(['b', 'c']);
  expect(loader.get('a', 0, 1000)).toBeDefined();
  release.shift()!();
  await tick();
  expect(loader.get('b', 0, 1000)).toBeDefined();
  loader.close();
});
it('reuses cached rows on return, refreshes overlapping data without clearing it, and hides disjoint stale data', async () => {
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
      Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
    ),
    loader = new TrackLoader(fetch, vi.fn());
  loader.update(plan(['a']));
  await tick();
  loader.update(plan(['b']));
  await tick();
  loader.update(plan(['a']));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  loader.update({ ...plan(['a']), revision: 2 });
  expect(loader.get('a', 100, 1100)).toBeDefined();
  expect(loader.get('a', 1000, 2000)).toBeUndefined();
  await tick();
  expect(fetch).toHaveBeenCalledTimes(3);
  loader.close();
});
it('aborts obsolete time windows and bounds the cache and batch size', async () => {
  const signals: AbortSignal[] = [],
    release: (() => void)[] = [],
    loader = new TrackLoader(
      async (ids, p, signal) => {
        signals.push(signal);
        await new Promise<void>((resolve) => release.push(resolve));
        return ids.map((id) => ({
          subjectId: id,
          data: row(id, p.fromMs, p.toMs),
        }));
      },
      vi.fn(),
      2,
    );
  loader.update(plan(['a']));
  await tick();
  loader.update(plan(['b'], 1000, 2000));
  expect(signals[0].aborted).toBe(true);
  release.shift()!();
  await tick();
  release.shift()!();
  await tick();
  expect(loader.get('a', 0, 1000)).toBeUndefined();
  expect(loader.get('b', 1000, 2000)).toBeDefined();
  loader.close();
});

it('retries a transient failure without needing a clock refresh and cancels retries on close', async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
  );
  fetch.mockRejectedValueOnce(new TypeError('network interrupted'));
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    expect(loader.failed('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(loader.get('a', 0, 1000)).toBeDefined();
    expect(loader.failed('a')).toBe(false);
    fetch.mockRejectedValueOnce(new TypeError('network interrupted'));
    loader.update({ ...plan(['a']), revision: 2 });
    await tick();
    loader.close();
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    loader.close();
    warning.mockRestore();
    vi.useRealTimers();
  }
});

it.each([400, 401, 403])('does not timer-retry permanent HTTP %s errors', async (status) => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fetch = vi.fn(() => Promise.reject(new ApiError('invalid request', status)));
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    expect(loader.failed('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    loader.close();
    warning.mockRestore();
    vi.useRealTimers();
  }
});
it('drops a pending retry when navigating to a different window', async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
  );
  fetch.mockRejectedValueOnce(new ApiError('busy', 429));
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    loader.update(plan(['b'], 1000, 2000));
    await tick();
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(loader.get('b', 1000, 2000)).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    loader.close();
    warning.mockRestore();
    vi.useRealTimers();
  }
});

it.each(['http', 'read-budget'] as const)(
  'honors %s retry eligibility across content revisions and retries the latest plan at the deadline',
  async (kind) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetch = vi.fn((ids: string[], p: TrackPlan) =>
      Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
    );
    fetch.mockImplementationOnce(async () => {
      if (kind === 'read-budget') {
        await new Promise((resolve) => setTimeout(resolve, 15000));
        throw new ReadRetryError(new DOMException('Read timed out', 'TimeoutError'), 60000);
      }
      throw new ApiError('archive_busy', 503, undefined, 60000);
    });
    const loader = new TrackLoader(fetch, vi.fn());
    try {
      loader.update(plan(['a']));
      await vi.advanceTimersByTimeAsync(kind === 'read-budget' ? 15000 : 0);
      expect(loader.failed('a')).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetch).toHaveBeenCalledTimes(1);
      // A changed content version is not permission to ignore transport backoff.
      loader.update({ ...plan(['a']), revision: 2 });
      await tick();
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60000 - Date.now() - 1);
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][1].revision).toBe(2);
      expect(loader.get('a', 0, 1000)).toBeDefined();
      expect(loader.failed('a')).toBe(false);
    } finally {
      loader.close();
      warning.mockRestore();
      vi.useRealTimers();
    }
  },
);

it('keeps local network backoff through revisions and time-window changes for the same subject', async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
  );
  fetch.mockRejectedValueOnce(new TypeError('network interrupted'));
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    await vi.advanceTimersByTimeAsync(1000);
    loader.update({ ...plan(['a'], 1000, 2000), revision: 2 });
    await tick();
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(loader.get('a', 1000, 2000)).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    loader.close();
    warning.mockRestore();
    vi.useRealTimers();
  }
});

it('preserves overlapping reads during scroll and ignores edits outside a cached window', async () => {
  let finish!: () => void;
  const fetch = vi.fn(async (ids: string[], p: TrackPlan, signal: AbortSignal) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    expect(signal.aborted).toBe(false);
    return ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }));
  });
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    loader.pause();
    loader.update(plan(['a']));
    loader.invalidate(['a'], { fromMs: 1000, toMs: 2000 });
    finish();
    await tick();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(loader.get('a', 0, 1000)).toBeDefined();
    loader.invalidate(['a'], { fromMs: 999, toMs: 2000 });
    expect(fetch).toHaveBeenCalledTimes(2);
    finish();
    await tick();
  } finally {
    loader.close();
  }
});

it.each([false, true])(
  'backs off on a stalled gap and checks sooner after progress (mixed refresh %s)',
  async (mixed) => {
    vi.useFakeTimers();
    const remaining = [900, 900, 400, 0];
    const fetch = vi.fn(() => {
      const toMs = remaining.shift();
      return Promise.resolve([
        {
          subjectId: 'a',
          data: {
            ...row('a'),
            pendingRanges: toMs ? [{ fromMs: 0, toMs }] : [],
            ...(mixed && toMs ? { refreshRanges: [{ fromMs: 0, toMs: 1000 }] } : {}),
          },
        },
      ]);
    });
    const loader = new TrackLoader(fetch, vi.fn());
    try {
      loader.update(plan(['a']));
      await tick();
      await vi.advanceTimersByTimeAsync(300);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(599);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(300);
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      loader.close();
      vi.useRealTimers();
    }
  },
);

it('reuses published pixels through cold refreshes and retries until authoritative empty data arrives', async () => {
  vi.useFakeTimers();
  const old = row('a');
  old.coverage.buckets = [
    { fromMs: 0, toMs: 1000, mediaFromMs: 20, mediaToMs: 24, coveredMs: 4, segmentCount: 1 },
  ];
  const fetch = vi
    .fn()
    .mockResolvedValueOnce([{ subjectId: 'a', data: old }])
    .mockResolvedValueOnce([
      { subjectId: 'a', data: { ...row('a'), pendingRanges: [{ fromMs: 0, toMs: 1000 }] } },
    ])
    .mockResolvedValueOnce([{ subjectId: 'a', data: row('a') }]);
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    loader.invalidate(['a']);
    await tick();
    expect(loader.get('a', 0, 1000)).toBe(old);
    await vi.advanceTimersByTimeAsync(300);
    expect(loader.get('a', 0, 1000)?.coverage.buckets).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    loader.close();
    vi.useRealTimers();
  }
});
it('renders a stale published empty tile immediately and retries it without lighting the row', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce([
      { subjectId: 'a', data: { ...row('a'), refreshRanges: [{ fromMs: 0, toMs: 1000 }] } },
    ])
    .mockResolvedValueOnce([{ subjectId: 'a', data: row('a') }]);
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    expect(loader.getVisible(['a'], 0, 1000, 60).get('a')?.data?.pendingRanges).toBeUndefined();
    await vi.advanceTimersByTimeAsync(300);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    loader.close();
    vi.useRealTimers();
  }
});
it('keeps the retained layout but applies a confirmed visible-unit window from an unpublished replacement', async () => {
  const old = row('a');
  const extent = { fromMs: 0, toMs: 1000 };
  old.coverage.buckets = [{ ...extent, coveredMs: 1000, segmentCount: 1 }];
  const dirty = row('a');
  const observed = { ...extent, revision: 4, spans: [] };
  dirty.coverage.visibleUnitRanges = [observed];
  const fetch = vi
    .fn()
    .mockResolvedValueOnce([{ subjectId: 'a', data: old }])
    .mockResolvedValueOnce([{ subjectId: 'a', data: { ...dirty, pendingRanges: [extent] } }]);
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a']));
    await tick();
    loader.invalidate(['a']);
    await tick();
    expect(loader.get('a', 0, 1000)?.coverage.visibleUnitRanges).toEqual([observed]);
  } finally {
    loader.close();
  }
});
it('immediately stitches previously displayed windows before loading an expanded viewport', async () => {
  const fetch = vi.fn((ids: string[], p: TrackPlan) =>
    Promise.resolve(ids.map((id) => ({ subjectId: id, data: row(id, p.fromMs, p.toMs) }))),
  );
  const loader = new TrackLoader(fetch, vi.fn());
  try {
    loader.update(plan(['a'], 0, 1000));
    await tick();
    loader.update(plan(['a'], 2000, 3000));
    await tick();
    const data = loader.get('a', 0, 3000);
    expect(data?.coverage).toMatchObject({ fromMs: 0, toMs: 3000 });
    expect(data?.pendingRanges).toEqual([{ fromMs: 1000, toMs: 2000 }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    loader.close();
  }
});
