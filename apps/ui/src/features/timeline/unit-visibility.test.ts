import type { CoverageResponse } from '@st-vault/api-schema';
import { expect, it } from 'vitest';
import { clipVisibility, retainVisibility } from './unit-visibility';

const extent = { fromMs: 0, toMs: 60 };
const old = { ...extent, revision: 2, spans: [{ fromMs: 10, toMs: 50 }] };
const cached = {
  coverage: {
    ...extent,
    subjectId: 'a',
    revision: 1,
    unlocatedCount: 0,
    buckets: [],
    visibleUnitRanges: [old],
  } satisfies CoverageResponse,
};

it('replaces only the observed window and retains a newer confirmation across a late read', () => {
  const empty = { fromMs: 20, toMs: 40, revision: 4, spans: [] };
  const current = retainVisibility(cached, [empty]);
  const expected = [
    { fromMs: 0, toMs: 20, revision: 2, spans: [{ fromMs: 10, toMs: 20 }] },
    empty,
    { fromMs: 40, toMs: 60, revision: 2, spans: [{ fromMs: 40, toMs: 50 }] },
  ];
  expect(current.coverage.visibleUnitRanges).toEqual(expected);
  expect(retainVisibility(current, [old]).coverage.visibleUnitRanges).toEqual(expected);
  expect(retainVisibility(cached)).toBe(cached);
  expect(clipVisibility([old], { fromMs: 60, toMs: 70 })).toEqual([]);
});
