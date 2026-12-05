import { expect, it } from 'vitest';
import { EmptyDaySweep } from './empty-day-sweep.js';

it('keeps one sweep id while resuming and forgets drained ranges on a fresh cursor', () => {
  const sweep = new EmptyDaySweep();
  const first = sweep.enter(0);
  sweep.mark(1000);
  expect(sweep.includes(1000)).toBe(true);
  // A resume cursor keeps the sweep, so the worker may reuse its physical snapshot.
  expect(sweep.enter(1000)).toBe(first);
  expect(sweep.enter(2000)).toBe(first);
  expect(sweep.includes(1000)).toBe(true);
  // A zero cursor means the previous drain finished; nothing carries over.
  const next = sweep.enter(0);
  expect(next).not.toBe(first);
  expect(sweep.includes(1000)).toBe(false);
});
