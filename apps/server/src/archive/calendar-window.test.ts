import { expect, it } from 'vitest';
import { retainRecent } from './calendar-window.js';

it('keeps whole newer ranges and clips the range holding the budget boundary', () => {
  expect(
    retainRecent(
      [
        { fromMs: 0, toMs: 100 },
        { fromMs: 200, toMs: 300 },
        { fromMs: 400, toMs: 500 },
      ],
      150,
    ),
  ).toEqual([
    { fromMs: 250, toMs: 300 },
    { fromMs: 400, toMs: 500 },
  ]);
});

it('returns the window untouched once it fits and never invents time', () => {
  const ranges = [
    { fromMs: 10, toMs: 20 },
    { fromMs: 30, toMs: 40 },
  ];
  expect(retainRecent(ranges, 1000)).toEqual(ranges);
  expect(retainRecent(ranges, 0)).toEqual([]);
  expect(retainRecent([], 1000)).toEqual([]);
});
