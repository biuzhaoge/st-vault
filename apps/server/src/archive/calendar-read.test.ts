import { expect, it, vi } from 'vitest';
import { directoryStepMs, MAX_DIRECTORY_BUCKETS } from '@st-vault/api-schema';
import { CalendarRead } from './calendar-read.js';
import { fillsEmptyDay, MediaRevisions } from './media-revisions.js';

it('shares a civil-day lookup across requests and cancels SQL only when its last consumer leaves', async () => {
  const reads = new CalendarRead('Asia/Shanghai'),
    at = Date.UTC(2026, 11, 1, 6);
  const start = vi.fn(
    (signal: AbortSignal) =>
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))),
      ),
  );
  const a = new AbortController(),
    b = new AbortController();
  const first = reads.read(at, start, a.signal),
    second = reads.read(at + 1000, start, b.signal);
  a.abort();
  await expect(first).rejects.toHaveProperty('name', 'AbortError');
  expect(start.mock.calls[0][0].aborted).toBe(false);
  reads.invalidate(at);
  const third = reads.read(at, start, b.signal);
  expect(start).toHaveBeenCalledTimes(1);
  reads.invalidate(at - 86400000);
  expect(await reads.read(at, () => Promise.resolve([]))).toEqual([]);
  b.abort();
  await Promise.all([
    expect(second).rejects.toHaveProperty('name', 'AbortError'),
    expect(third).rejects.toHaveProperty('name', 'AbortError'),
  ]);
  expect(start.mock.calls[0][0].aborted).toBe(true);
});

it('counts visible civil dates across DST and skips folded dates for index selection', () => {
  const calendar = new CalendarRead('America/New_York');
  const start = Date.parse('2026-11-01T00:00:00-04:00');
  const end = Date.parse('2026-11-02T00:00:00-05:00');
  expect(end - start).toBe(25 * 3600000);
  const days = calendar.visibleDays([{ fromMs: start, toMs: end }]);
  expect(days).toBe(1);
  expect((end - start) / directoryStepMs(days)).toBe(100);
  expect((end - start + 6 * 86400000) / directoryStepMs(7)).toBe(169);
  expect(MAX_DIRECTORY_BUCKETS).toBeGreaterThanOrEqual(169);
  expect(
    calendar.visibleDays([
      { fromMs: start, toMs: start + 1 },
      { fromMs: start + 3, toMs: end },
      { fromMs: end + 9 * 86400000, toMs: end + 11 * 86400000 },
    ]),
  ).toBe(3);
});
it('requires every committed revision before narrowing a refresh', () => {
  const changes = new MediaRevisions();
  const first = { subjectId: 'a', fromMs: 1, toMs: 2 };
  changes.record(2, first);
  changes.record(4, first);
  expect(changes.between(1, 4)).toBeUndefined();
  expect(changes.between(3, 4)).toEqual([first]);
  expect(changes.between(4, 4)).toEqual([]);
  for (let i = 5; i < 2055; i++) changes.record(i, first);
  expect(changes.between(3, 2054)).toBeUndefined();
});

it('reuses occupied historical dates and detects backfill crossing a cached empty day', () => {
  const gaps = [
    { fromMs: 10, toMs: 20 },
    { fromMs: 30, toMs: 50 },
  ];
  expect(fillsEmptyDay(gaps, 20, 30)).toBe(false);
  expect(fillsEmptyDay(gaps, 19, 30)).toBe(true);
  expect(fillsEmptyDay(gaps, 0, 10)).toBe(false);
  expect(fillsEmptyDay(gaps, 5, 55)).toBe(true);
  expect(fillsEmptyDay(gaps, 50, 60)).toBe(false);
});
