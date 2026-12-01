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
  hours: [
    {
      subject: id,
      hour: 0,
      cells: [
        {
          ...empty,
          fromMs: 73,
          toMs: 74,
          coveredMs: 1,
          publicMs: quarter,
          seen: true,
          favorite: true,
        },
        empty,
        empty,
        empty,
      ],
    },
  ],
  pending: [{ subject: id, hour }],
});
describe('bounded directory display', () => {
  it('returns a ready half of a cold two-hour cell, preserving a one-ms clip', () => {
    const batch = buildDirectoryOverview(input, fixture());
    expect(batch.hourRows).toBe(1);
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
