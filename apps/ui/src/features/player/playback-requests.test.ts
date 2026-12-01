import type { PlaybackResponse, Subject } from '@st-vault/api-schema';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, request } from '../../shared/lib/api';
import { openArchiveSource, openLiveSource, prepareArchiveContinuation } from './playback-requests';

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

it('shares a single reservation request across waiting consumers and cancels a queued intent locally', async () => {
  let grant!: (id: { sessionId: string }) => void;
  read.mockImplementation((path) =>
    path.endsWith('/live-reservation')
      ? new Promise((resolve) => {
          grant = resolve;
        })
      : Promise.resolve({}),
  );
  const cancelled = new AbortController();
  const first = openLiveSource(subject, signal, 'previous');
  const second = openLiveSource(subject, cancelled.signal);
  const third = openLiveSource(subject, signal);
  const withdrawn = expect(second).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  cancelled.abort();
  await withdrawn;
  const headers = new Headers(read.mock.calls[0][1]?.headers);
  expect(headers.get('x-stv-replace-live')).toBe('previous');
  expect(headers.get('x-stv-live-reservation')).toMatch(/^[a-f0-9-]{36}$/);
  grant({ sessionId: 'first' });
  await first;
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  grant({ sessionId: 'third' });
  await third;
  expect(
    read.mock.calls.filter(([path]) => path.endsWith('/live')).map(([, init]) => init?.headers),
  ).toEqual([{ 'x-stv-live-reservation': 'first' }, { 'x-stv-live-reservation': 'third' }]);
});

it('releases the client-known slot when its grant response is lost', async () => {
  read.mockRejectedValueOnce(new TypeError('response lost'));
  await expect(openLiveSource(subject, signal)).rejects.toThrow('response lost');
  const headers = new Headers(read.mock.calls[0][1]?.headers);
  const id = headers.get('x-stv-live-reservation');
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  expect(read.mock.calls[1][0]).toBe(`/api/live/${id}`);
  expect(read.mock.calls[1][1]?.method).toBe('DELETE');
});
it('releases a replaced lease even when another page consumer is waiting for that slot', async () => {
  let grant!: (value: { sessionId: string }) => void;
  read.mockImplementation((path, init) => {
    if (path === '/api/live/previous' && init?.method === 'DELETE') grant({ sessionId: 'first' });
    if (path.endsWith('/live-reservation') && !grant)
      return new Promise((resolve) => {
        grant = resolve;
      });
    return Promise.resolve({ sessionId: 'replacement' });
  });
  const first = openLiveSource(subject, signal);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const replacement = openLiveSource(subject, signal, 'previous');
  await Promise.all([first, replacement]);
  expect(
    read.mock.calls.some(
      ([path, init]) => path === '/api/live/previous' && init?.method === 'DELETE',
    ),
  ).toBe(true);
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
