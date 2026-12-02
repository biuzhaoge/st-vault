import type { PlaybackResponse, Subject } from '@st-vault/api-schema';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, request } from '../../shared/lib/api';
import { openArchiveSource, openLiveSource, prepareArchiveContinuation } from './playback-requests';
import { releaseLive } from './live-session';

vi.mock(import('../../shared/lib/api'), async (original) => ({
  ...(await original()),
  request: vi.fn(),
}));

const subject = { id: 'test:42' } as Subject;
const signal = new AbortController().signal;
const range = { fromMs: 100, toMs: 200 };
const current = {
  kind: 'archive' as const,
  subject,
  playback: { rangeFromMs: 100, rangeToMs: 200, nextAtMs: 200 } as PlaybackResponse,
};
const read = vi.mocked(request);
function sentBody(call: number): unknown {
  const body = read.mock.calls[call][1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON request');
  return JSON.parse(body) as unknown;
}
beforeEach(() => {
  read.mockReset();
  read.mockResolvedValue({});
});

it('starts three opens in parallel, skips a cancelled waiter and serves the remaining rooms in arrival order', async () => {
  const pending: (() => void)[] = [];
  read.mockImplementation(
    () =>
      new Promise((resolve) => {
        pending.push(() => resolve({}));
      }),
  );
  const cancelled = new AbortController();
  const controllers = Array.from({ length: 6 }, (_, index) =>
    index === 3 ? cancelled.signal : signal,
  );
  const attempts = controllers.map((scope, index) =>
    openLiveSource({ ...subject, id: String(index) }, scope, index === 0 ? 'previous' : undefined),
  );
  const withdrawn = expect(attempts[3]).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  const headers = new Headers(read.mock.calls[0][1]?.headers);
  expect(headers.get('x-stv-replace-live')).toBe('previous');
  expect(headers.get('x-stv-live-id')).toMatch(/^[a-f0-9-]{36}$/);
  cancelled.abort();
  await withdrawn;
  pending.shift()!();
  await attempts[0];
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
  pending.shift()!();
  await attempts[1];
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(5));
  pending.splice(0).forEach((complete) => complete());
  await Promise.allSettled(attempts);
  expect(read.mock.calls.map(([url]) => url)).toEqual(
    [0, 1, 2, 4, 5].map((id) => `/api/subjects/${id}/live`),
  );
});

it('releases the client-known lease when its opening response is lost', async () => {
  read.mockRejectedValueOnce(new TypeError('response lost'));
  await expect(openLiveSource(subject, signal)).rejects.toThrow('response lost');
  const id = new Headers(read.mock.calls[0][1]?.headers).get('x-stv-live-id');
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  expect(read.mock.calls[1][0]).toBe(`/api/live/${id}`);
  expect(read.mock.calls[1][1]?.method).toBe('DELETE');
});
it('does not release an existing lease when the server explicitly rejects the request', async () => {
  read.mockRejectedValueOnce(new ApiError('live_busy', 429));
  await expect(openLiveSource(subject, signal)).rejects.toMatchObject({ status: 429 });
  expect(read).toHaveBeenCalledOnce();
});
it('combines simultaneous viewer releases into bounded requests while preserving exit delivery', async () => {
  const ids = Array.from({ length: 69 }, (_, i) => `session-${i}`);
  await Promise.all(ids.map((id, i) => releaseLive(id, i === 0)));
  expect(read.mock.calls.map(([path]) => path)).toEqual(['/api/live/close', '/api/live/close']);
  expect(sentBody(0)).toEqual({ sessionIds: ids.slice(0, 64) });
  expect(sentBody(1)).toEqual({ sessionIds: ids.slice(64) });
  expect(read.mock.calls.map(([, options]) => options?.keepalive)).toEqual([true, false]);
});
it('retains the explicit unit and recovery gap policy for a deleted archive target', async () => {
  const reopened = await openArchiveSource(subject, 490, range, signal, {
    unitId: 'u',
    reselecting: true,
  });
  expect(reopened.unitId).toBe('u');
  expect(sentBody(0)).toEqual({
    subjectId: subject.id,
    targetUtcMs: 199,
    windowMs: 120000,
    fromMs: 100,
    toMs: 200,
    unitId: 'u',
    gapPolicy: 'next-or-previous',
  });
  expect(read.mock.calls[0][1]?.signal).toBe(signal);
});

it('stops at a fixed end, extends an open unit, and keeps a following seek unbounded', async () => {
  expect(await prepareArchiveContinuation(current, range, true, signal)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  const active = { ...current, playback: { ...current.playback, openUnitId: 'open' } };
  await prepareArchiveContinuation(active, range, true, signal);
  await prepareArchiveContinuation(active, range, false, signal);
  expect(read.mock.calls.map((_, call) => sentBody(call))).toEqual([
    {
      subjectId: subject.id,
      targetUtcMs: 200,
      fromMs: 100,
      toMs: 201,
      openUnitId: 'open',
      gapPolicy: 'next',
    },
    { subjectId: subject.id, targetUtcMs: 200, openUnitId: 'open', gapPolicy: 'next' },
  ]);
});

it('ends a continuation on a coverage gap and propagates unrelated errors', async () => {
  read.mockRejectedValueOnce(new ApiError('coverage_gap', 404));
  expect(await prepareArchiveContinuation(current, range, false, signal)).toBeNull();
  const offline = new Error('offline');
  read.mockRejectedValueOnce(offline);
  await expect(prepareArchiveContinuation(current, range, false, signal)).rejects.toBe(offline);
});
