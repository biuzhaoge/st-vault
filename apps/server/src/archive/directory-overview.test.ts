import { describe, expect, it } from 'vitest';
import { buildDirectoryOverview } from './directory-overview.js';
const hour = 3600000,
  quarter = hour / 4,
  id = 'stripchat:1';
const range = (fromMs: number, toMs: number) => ({ fromMs, toMs });
const input = { ids: [id], from: 0, to: 2 * hour, buckets: 1, ranges: [range(0, 2 * hour)] };
const empty = {
  fromMs: null,
  toMs: null,
  coveredMs: 0,
  publicMs: 0,
  privateMs: 0,
  offlineMs: 0,
  seen: false,
  unread: false,
  favorite: false,
};
const fixture = () => ({
  subjects: [{ id, unlocatedCount: 3 }],
  revision: 7,
  stepMs: 900000 as const,
  sqlRows: 8,
  tiles: [
    {
      subject: id,
      start: 0,
      cell: {
        ...empty,
        fromMs: 73,
        toMs: 74,
        coveredMs: 1,
        publicMs: quarter,
        seen: true,
        favorite: true,
      },
    },
  ],
  pending: [0, 1, 2, 3].map((n) => ({ subject: id, start: hour + n * quarter })),
});
describe('bounded directory display', () => {
  it('returns a ready half of a cold two-hour cell, preserving a one-ms clip', () => {
    const batch = buildDirectoryOverview(input, fixture());
    expect(batch.tileRows).toBe(8);
    expect(batch.occupiedTiles).toBe(1);
    expect(batch.rows[0].pendingRanges).toEqual([range(hour, 2 * hour)]);
    const row = batch.rows[0];
    expect(row.coverage.buckets).toEqual([
      { ...range(0, hour), coveredMs: 1, segmentCount: 1, mediaFromMs: 73, mediaToMs: 74 },
    ]);
    expect(row.coverage.favoriteSpans).toEqual([range(73, 74)]);
    expect(row.coverage.protectedSpans).toBeUndefined();
    expect(row.status.buckets[0].durationsMs).toEqual({
      PUBLIC: quarter,
      PRIVATE: 0,
      OFFLINE: 0,
      UNKNOWN: hour - quarter,
    });
  });
  it('preserves distinct tint edges within a quarter and across mixed quarters of one coarse cell', () => {
    const summary = fixture();
    const cells = [0, 1, 2, 3].map((i) => {
      const start = i * quarter;
      return {
        ...empty,
        fromMs: start,
        toMs: start + 90,
        coveredMs: 90,
        seen: true,
        unread: true,
        favorite: i === 0,
        seenSpans: [range(start, start + 60)],
        unreadSpans: [range(start + 60, start + 90)],
        favoriteSpans: i === 0 ? [range(start + 10, start + 11)] : [],
      };
    });
    const view = buildDirectoryOverview(
      { ...input, from: 20, to: hour, ranges: [range(20, hour)] },
      { ...summary, tiles: cells.map((cell, i) => ({ subject: id, start: i * quarter, cell })) },
    ).rows[0].coverage;
    expect(view.seenSpans).toEqual([range(20, 60), ...cells.slice(1).flatMap((c) => c.seenSpans)]);
    expect(view.unreadSpans).toEqual(cells.flatMap((c) => c.unreadSpans));
    expect(view.favoriteSpans).toBeUndefined();
  });
  it('bounds published transitions without extending either tone across omitted runs', () => {
    const summary = fixture(),
      seenSpans = Array.from({ length: 8 }, (_, i) => range(i * 10, i * 10 + 4)),
      unreadSpans = seenSpans.map((s) => range(s.toMs, s.toMs + 6));
    const cell = {
      ...empty,
      fromMs: 0,
      toMs: 80,
      coveredMs: 80,
      seen: true,
      unread: true,
      seenSpans,
      unreadSpans,
    };
    const cov = buildDirectoryOverview(input, {
      ...summary,
      tiles: [{ subject: id, start: 0, cell }],
    }).rows[0].coverage;
    expect(cov.seenSpans).toHaveLength(4);
    expect(cov.unreadSpans).toHaveLength(4);
    for (const s of cov.seenSpans!) expect(seenSpans).toContainEqual(s);
    for (const s of cov.unreadSpans!) expect(unreadSpans).toContainEqual(s);
  });
  it('does not paint folded dates or future live status', () => {
    const summary = fixture();
    summary.pending = [];
    const projected = buildDirectoryOverview(
      { ...input, to: 11 * hour, ranges: [range(0, hour), range(10 * hour, 11 * hour)] },
      summary,
      quarter / 2,
    );
    const row = projected.rows[0];
    expect(row.status.buckets.map(({ fromMs, toMs }) => range(fromMs, toMs))).toEqual([
      range(0, hour),
      range(10 * hour, 11 * hour),
    ]);
    expect(row.status.buckets[0].durationsMs.PUBLIC).toBe(quarter / 2);
    expect(row.pendingRanges).toBeUndefined();
  });
  it('distinguishes known empty and cold portions of a clipped coarse patch', () => {
    const stepMs = 7200000,
      from = stepMs - 37,
      to = stepMs + 32;
    const patch = buildDirectoryOverview(
      { ids: [id], from, to, buckets: 1, ranges: [range(from, to)] },
      {
        ...fixture(),
        stepMs,
        tiles: [{ subject: id, start: 0, cell: empty }],
        pending: [{ subject: id, start: stepMs }],
      },
    );
    expect(patch.rows[0].coverage).toMatchObject({ fromMs: from, toMs: to, buckets: [] });
    expect(patch.rows[0].status.buckets.map((b) => range(b.fromMs, b.toMs))).toEqual([
      range(from, stepMs),
    ]);
    expect(patch.rows[0].pendingRanges).toEqual([range(stepMs, to)]);
    expect(patch.stepMs).toBe(stepMs);
  });
  it('returns previously published footage while requiring a refresh until the replacement is authoritative', () => {
    const summary = fixture(),
      rangeMs = range(0, quarter);
    const request = { ids: [id], from: 0, to: quarter, buckets: 1, ranges: [rangeMs] };
    const updating = buildDirectoryOverview(request, {
      ...summary,
      pending: [{ subject: id, start: 0, published: true }],
    }).rows[0];
    expect(updating.coverage.buckets[0]?.mediaFromMs).toBe(73);
    expect(updating.pendingRanges).toBeUndefined();
    expect(updating.refreshRanges).toEqual([rangeMs]);
    expect(updating.coverage.revision).toBe(0);
    const staleEmpty = buildDirectoryOverview(request, {
      ...summary,
      tiles: [],
      pending: [{ subject: id, start: 0, published: true }],
    }).rows[0];
    expect(staleEmpty.pendingRanges).toBeUndefined();
    expect(staleEmpty.refreshRanges).toEqual([rangeMs]);
    const replaced = buildDirectoryOverview(request, { ...summary, tiles: [], pending: [] })
      .rows[0];
    expect(replaced.coverage.buckets).toEqual([]);
    expect(replaced.pendingRanges).toBeUndefined();
  });
  it('preserves requested subject order and reports unknown ids', () => {
    const summary = fixture();
    summary.subjects.push({ id: 'stripchat:2', unlocatedCount: 0 });
    const ids = ['stripchat:2', id];
    expect(buildDirectoryOverview({ ...input, ids }, summary).rows.map((x) => x.subjectId)).toEqual(
      ids,
    );
    expect(() => buildDirectoryOverview({ ...input, ids: ['stripchat:19'] }, summary)).toThrow(
      'SUBJECT_NOT_FOUND',
    );
  });
});
