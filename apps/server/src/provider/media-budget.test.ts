import { expect, it } from 'vitest';
import { MediaBudget } from './media-budget.js';

it('accepts the execution plan capacity while preserving FIFO cancellation and accounting', async () => {
  const budget = new MediaBudget(64);
  const signal = new AbortController().signal;
  const releases = await Promise.all(Array.from({ length: 64 }, () => budget.acquire(signal)));
  const cancel = new AbortController();
  const cancelled = expect(budget.acquire(cancel.signal)).rejects.toThrow('cancelled');
  let admitted = false;
  const queued = budget.acquire(signal).then((release) => {
    admitted = true;
    return release;
  });
  expect(budget.stats()).toEqual({ active: 64, waiting: 2, limit: 64 });
  cancel.abort();
  await cancelled;
  expect(admitted).toBe(false);
  releases.pop()!();
  const release = await queued;
  expect(budget.stats()).toEqual({ active: 64, waiting: 0, limit: 64 });
  release();
  release();
  releases.forEach((done) => done());
  expect(budget.stats()).toEqual({ active: 0, waiting: 0, limit: 64 });
  expect(() => new MediaBudget(1025)).toThrow('invalid-media-concurrency');
});
it('drains outstanding reads before granting one pressure slot, then restores capacity in FIFO order', async () => {
  let busy = false;
  const budget = new MediaBudget(3, () => busy);
  const signal = new AbortController().signal;
  const inFlight = await Promise.all([1, 2, 3].map(() => budget.acquire(signal)));
  busy = true;
  const queued = [1, 2, 3].map(() => budget.acquire(signal));
  inFlight[0]();
  inFlight[1]();
  expect(budget.stats()).toEqual({ active: 1, waiting: 3, limit: 1 });
  inFlight[2]();
  const first = await queued[0];
  expect(budget.stats()).toEqual({ active: 1, waiting: 2, limit: 1 });
  busy = false;
  first();
  const remaining = await Promise.all(queued.slice(1));
  expect(budget.stats()).toEqual({ active: 2, waiting: 0, limit: 3 });
  remaining.forEach((release) => release());
});
