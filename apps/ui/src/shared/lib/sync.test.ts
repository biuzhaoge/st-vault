import { afterEach, expect, it, vi } from 'vitest';
import type * as React from 'react';
import {
  usePageSync,
  notifySubjectChange,
  useSyncClock,
  useSyncRefresh,
  syncReadFailure,
  type SyncReadResult,
} from './sync';
import { request } from './api';
import { activateClient, clientId, clientSignal, SESSION_ENDED } from './workspace-client';
const effects = vi.hoisted(() => [] as (() => void | (() => void))[]);
vi.mock('react', async (original) => ({
  ...(await original<typeof React>()),
  useEffect: (effect: () => void | (() => void)) => effects.push(effect),
  useRef: (value: unknown) => ({ current: value }),
}));
const cleanups: (() => void)[] = [];
class Stream extends EventTarget {
  static current: Stream;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    super();
    Stream.current = this;
  }
  close(): void {
    this.onopen = null;
    this.onerror = null;
  }
  open(): void {
    this.onopen?.();
    this.dispatchEvent(new MessageEvent('ready'));
  }
  clock(): void {
    this.dispatchEvent(
      new MessageEvent('clock', { data: JSON.stringify({ atMs: Date.now(), intervalMs: 5000 }) }),
    );
  }
}
function environment(): void {
  vi.useFakeTimers();
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }),
  );
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('EventSource', Stream);
}
function mount(): void {
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  effects.length = 0;
  activateClient();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('receives takeover in a background tab without waking business reads or reconnecting', async () => {
  environment();
  usePageSync(true);
  const read = vi.fn(() => Promise.resolve());
  useSyncRefresh(['subjects'], read);
  mount();
  const stream = Stream.current;
  expect(new URL(stream.url, 'http://localhost').searchParams.get('stvClient')).toBe(clientId());
  stream.open();
  await vi.advanceTimersByTimeAsync(100);
  Object.assign(document, { visibilityState: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  stream.dispatchEvent(
    new MessageEvent('change', { data: JSON.stringify({ topics: ['subjects'] }) }),
  );
  const ended = vi.fn();
  window.addEventListener(SESSION_ENDED, ended);
  stream.dispatchEvent(new MessageEvent('session-ended', { data: '{}' }));
  expect(ended).toHaveBeenCalledOnce();
  expect(clientSignal().aborted).toBe(true);
  Object.assign(document, { visibilityState: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(31000);
  expect(Stream.current).toBe(stream);
  expect(read).toHaveBeenCalledTimes(1);
});
it('starts a new scope without the background notification delay', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  useSyncRefresh(['timeline'], read, true, 'next-page');
  mount();
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
});
it('merges a burst into one read instead of reading once per notification', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  useSyncRefresh(['subjects'], read, true, '', { minimumIntervalMs: 1000 });
  mount();
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
  for (let index = 0; index < 8; index++) {
    notifySubjectChange('stripchat:1', ['subjects']);
    await vi.advanceTimersByTimeAsync(80);
  }
  // Eight notifications inside 640ms stay behind the interval; nothing is dropped.
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(400);
  expect(read).toHaveBeenCalledTimes(2);
});
it('samples optional visual updates on the existing clock and resumes after a clock correction', () => {
  environment();
  const visual = vi.fn(),
    ordinary = vi.fn();
  useSyncClock(visual, true, 30000);
  useSyncClock(ordinary);
  mount();
  for (const at of [10000, 15000, 39000, 40000, 3000]) {
    window.dispatchEvent(new CustomEvent('stv-clock', { detail: at }));
  }
  expect(ordinary.mock.calls.flat()).toEqual([10000, 15000, 39000, 40000, 3000]);
  expect(visual.mock.calls.flat()).toEqual([10000, 40000, 3000]);
});
it('reads once after the first stream is ready and still compensates a later reconnection', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['subjects'], read);
  mount();
  await vi.advanceTimersByTimeAsync(60);
  expect(read).not.toHaveBeenCalled();
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
  Stream.current.onerror?.();
  await vi.advanceTimersByTimeAsync(2000);
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
});
it('keeps fallback reads running if connections break before their baseline is ready', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['subjects'], read);
  mount();
  const disconnectBeforeReady = () => {
    Stream.current.onopen?.();
    Stream.current.clock();
    Stream.current.onerror?.();
  };
  disconnectBeforeReady();
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(1);
  disconnectBeforeReady();
  await vi.advanceTimersByTimeAsync(3100);
  expect(read).toHaveBeenCalledTimes(2);
});
it('cancels an obsolete scope before starting its replacement immediately', async () => {
  environment();
  const signals: AbortSignal[] = [];
  const read = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return Promise.resolve();
  });
  useSyncRefresh(['timeline'], read, true, 'old');
  mount();
  await Promise.resolve();
  cleanups.pop()!();
  useSyncRefresh(['timeline'], read, true, 'new');
  mount();
  await Promise.resolve();
  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);
});
it('retains a business invalidation received during the foreground read', async () => {
  environment();
  let finish!: () => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  useSyncRefresh(['timeline'], read);
  mount();
  await Promise.resolve();
  window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['timeline'] }));
  await vi.advanceTimersByTimeAsync(80);
  expect(read).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(80);
  expect(read).toHaveBeenCalledTimes(2);
});
it('keeps local deletion notifications scoped across personal and timeline subscriptions', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  useSyncRefresh(['personal', 'timeline'], read, true, '', {
    timelineSubjectId: 'stripchat:1',
    readOnMount: false,
  });
  mount();
  const range = { fromMs: 10, toMs: 20 };
  notifySubjectChange('stripchat:2', ['personal', 'timeline'], range);
  await vi.advanceTimersByTimeAsync(80);
  expect(read).not.toHaveBeenCalled();
  notifySubjectChange('stripchat:1', ['personal', 'timeline'], range);
  await vi.advanceTimersByTimeAsync(80);
  expect(read).toHaveBeenCalledWith(
    expect.any(AbortSignal),
    expect.objectContaining({ timelineWindow: range }),
  );
});
it('filters unrelated observation changes and retains broad invalidation', async () => {
  environment();
  const selected = vi.fn(() => Promise.resolve());
  const all = vi.fn(() => Promise.resolve());
  useSyncRefresh(['timeline', 'subjects'], selected, true, '', {
    timelineSubjectId: 'stripchat:1',
  });
  useSyncRefresh(['timeline', 'subjects'], all, true, '', { readOnMount: false });
  mount();
  await Promise.resolve();
  const observe = (id: string) =>
    window.dispatchEvent(
      new CustomEvent('stv-sync', { detail: { topics: ['timeline'], timelineSubjectIds: [id] } }),
    );
  observe('stripchat:2');
  observe('stripchat:3');
  await vi.advanceTimersByTimeAsync(80);
  expect(selected).toHaveBeenCalledTimes(1);
  expect(all).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
    timelineSubjectIds: ['stripchat:2', 'stripchat:3'],
  });
  observe('stripchat:1');
  window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['subjects'] }));
  await vi.advanceTimersByTimeAsync(80);
  expect(selected).toHaveBeenCalledTimes(2);
  expect(all).toHaveBeenLastCalledWith(expect.any(AbortSignal), {});
});
it('delivers a scoped seen write only to its subject, while retaining broad personal invalidations', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  useSyncRefresh(['seen', 'personal', 'timeline'], read, true, '', {
    readOnMount: false,
    timelineSubjectId: 'stripchat:1',
  });
  mount();
  const publish = (topics: string[]) =>
    window.dispatchEvent(
      new CustomEvent('stv-sync', {
        detail: { topics, timelineSubjectIds: ['stripchat:2'] },
      }),
    );
  publish(['seen']);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).not.toHaveBeenCalled();
  publish(['personal', 'timeline']);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
});
it('refreshes only the announced favorite row and never narrows a global personal heartbeat to another timeline row', async () => {
  environment();
  const personal = vi.fn(() => Promise.resolve());
  const rows = vi.fn(() => Promise.resolve());
  const snapshots = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['personal'], personal, true, '', {
    readOnMount: false,
    timelineSubjectId: 'stripchat:1',
  });
  useSyncRefresh(['personal', 'timeline'], rows, true, '', { readOnMount: false });
  useSyncRefresh(['timeline'], snapshots, true, '', { readOnMount: false });
  mount();
  Stream.current.open();
  const publish = async (topics: string[], id: string) => {
    Stream.current.dispatchEvent(
      new MessageEvent('change', { data: JSON.stringify({ topics, timelineSubjectIds: [id] }) }),
    );
    await vi.advanceTimersByTimeAsync(80);
  };
  await publish(['personal'], 'stripchat:2');
  expect(personal).not.toHaveBeenCalled();
  expect(snapshots).not.toHaveBeenCalled();
  expect(rows).toHaveBeenLastCalledWith(
    expect.any(AbortSignal),
    expect.objectContaining({ timelineSubjectIds: ['stripchat:2'] }),
  );
  await publish(['personal'], 'stripchat:1');
  expect(personal).toHaveBeenCalledOnce();
  await publish(['timeline', 'personal'], 'stripchat:2');
  expect(personal).toHaveBeenCalledTimes(2);
  expect(rows).toHaveBeenLastCalledWith(expect.any(AbortSignal), {});
  expect(snapshots).toHaveBeenCalledExactlyOnceWith(
    expect.any(AbortSignal),
    expect.objectContaining({ timelineSubjectIds: ['stripchat:2'] }),
  );
});
it('compensates a connection established after the initial read without losing later changes', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['timeline'], read);
  mount();
  await vi.advanceTimersByTimeAsync(250);
  expect(read).toHaveBeenCalledTimes(1);
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(79);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 10; i++)
    window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['timeline'] }));
  await vi.advanceTimersByTimeAsync(80);
  expect(read).toHaveBeenCalledTimes(3);
});
it('uses business changes rather than every clock to refresh stable data, with reconnect compensation', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['keys'], read);
  mount();
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
  Stream.current.clock();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
  Stream.current.onerror?.();
  await vi.advanceTimersByTimeAsync(2000);
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
});
it('keeps explicit progress reads and disconnected fallback on the shared clock', async () => {
  environment();
  const progress = vi.fn(() => Promise.resolve()),
    stable = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['system'], progress, true, '', { onClock: true });
  useSyncRefresh(['keys'], stable);
  mount();
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  Stream.current.clock();
  await vi.advanceTimersByTimeAsync(100);
  expect(progress).toHaveBeenCalledTimes(2);
  expect(stable).toHaveBeenCalledTimes(1);
  Stream.current.onerror?.();
  await vi.advanceTimersByTimeAsync(6000);
  expect(stable.mock.calls.length).toBeGreaterThan(1);
});
it('retries failed static subscriptions on clock only until a successful read', async () => {
  environment();
  const read = vi
    .fn()
    .mockResolvedValueOnce({ status: 'retry', notBeforeMs: 0 })
    .mockResolvedValue(undefined);
  const stable = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['personal'], read);
  useSyncRefresh(['keys'], stable);
  mount();
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  Stream.current.clock();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(stable).toHaveBeenCalledTimes(1);
  Stream.current.clock();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(stable).toHaveBeenCalledTimes(1);
});

it('recovers an exhausted safe read on the next healthy SSE clock without polling successful subscriptions', async () => {
  environment();
  let calls = 0;
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      ++calls <= 3
        ? new Response(JSON.stringify({ error: 'archive_busy' }), { status: 503 })
        : new Response(JSON.stringify({ ready: true })),
    ),
  );
  const read = vi.fn(async (signal: AbortSignal): Promise<SyncReadResult> => {
    try {
      await request('/api/static', { signal });
    } catch (error) {
      return syncReadFailure(error, signal);
    }
  });
  const stable = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['personal'], read);
  useSyncRefresh(['keys'], stable);
  mount();
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls).toBe(3);
  expect(read).toHaveBeenCalledTimes(1);
  Stream.current.clock();
  await vi.advanceTimersByTimeAsync(100);
  expect(calls).toBe(4);
  expect(read).toHaveBeenCalledTimes(2);
  expect(stable).toHaveBeenCalledTimes(1);
  Stream.current.clock();
  await vi.advanceTimersByTimeAsync(100);
  expect(calls).toBe(4);
  expect(read).toHaveBeenCalledTimes(2);
});
it.each([503, 429])(
  'keeps Retry-After status %s across exhausted reads, queued changes and healthy clocks',
  async (status) => {
    environment();
    let calls = 0;
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        ++calls === 1
          ? new Response(
              JSON.stringify({ error: status === 503 ? 'archive_busy' : 'rate_limited' }),
              {
                status,
                headers: { 'retry-after': '60' },
              },
            )
          : new Response(JSON.stringify({ ready: true })),
      ),
    );
    const read = vi.fn(async (signal: AbortSignal): Promise<SyncReadResult> => {
      try {
        await request('/api/static', { signal });
      } catch (error) {
        return syncReadFailure(error, signal);
      }
    });
    usePageSync(true);
    useSyncRefresh(['personal'], read);
    mount();
    Stream.current.open();
    for (let tick = 1; tick <= 4; tick++) {
      await vi.advanceTimersByTimeAsync(5000);
      Stream.current.clock();
      window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['personal'] }));
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);
    for (let tick = 5; tick <= 13; tick++) {
      await vi.advanceTimersByTimeAsync(5000);
      Stream.current.clock();
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
  },
);
it('does not retry a definitive authorization response whose body hits the deadline', async () => {
  environment();
  const fetcher = vi.fn((_path: string, options: RequestInit) =>
    Promise.resolve({
      ok: false,
      status: 401,
      headers: new Headers(),
      json: () =>
        new Promise((_resolve, reject) => {
          options.signal!.addEventListener('abort', () => {
            const reason: unknown = options.signal!.reason;
            reject(reason instanceof Error ? reason : new Error('aborted'));
          });
        }),
    }),
  );
  vi.stubGlobal('fetch', fetcher);
  const read = vi.fn(async (signal: AbortSignal): Promise<SyncReadResult> => {
    try {
      await request('/api/static', { signal });
    } catch (error) {
      return syncReadFailure(error, signal);
    }
  });
  usePageSync(true);
  useSyncRefresh(['personal'], read);
  mount();
  Stream.current.open();
  for (let tick = 1; tick <= 4; tick++) {
    await vi.advanceTimersByTimeAsync(5000);
    Stream.current.clock();
  }
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('paces closed-panel clock reads but processes a system change immediately', async () => {
  environment();
  const read = vi.fn(() => Promise.resolve());
  usePageSync(true);
  useSyncRefresh(['system'], read, true, '', { onClock: true, clockIntervalMs: 60000 });
  mount();
  Stream.current.open();
  await vi.advanceTimersByTimeAsync(100);
  for (let i = 0; i < 4; i++) {
    Stream.current.clock();
    await vi.advanceTimersByTimeAsync(5000);
  }
  expect(read).toHaveBeenCalledTimes(1);
  Stream.current.dispatchEvent(
    new MessageEvent('change', { data: JSON.stringify({ topics: ['system'] }) }),
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
});
it('cancels an active synchronized read while hidden and resumes the visible scope', async () => {
  environment();
  const reads: AbortSignal[] = [];
  useSyncRefresh(['personal'], (signal) => {
    reads.push(signal);
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
  });
  mount();
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toHaveLength(1);
  Object.assign(document, { visibilityState: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  expect(reads[0].aborted).toBe(true);
  window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['personal'] }));
  await vi.advanceTimersByTimeAsync(500);
  expect(reads).toHaveLength(1);
  Object.assign(document, { visibilityState: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['personal'] }));
  await vi.advanceTimersByTimeAsync(100);
  expect(reads).toHaveLength(2);
});
