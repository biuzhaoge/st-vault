import { expect, it } from 'vitest';
import { checkpointDue } from './portable-transactions.js';
const MiB = 1024 ** 2,
  snapshot = 5384000000;

it('keeps small deltas in the durable log and bounds recovery under continuous foreground demand', () => {
  expect(checkpointDue(18 * MiB, 800, snapshot, 300000, false)).toBe(false);
  expect(checkpointDue(7 * MiB, 800, snapshot, 86400000, false)).toBe(false);
  expect(checkpointDue(18 * MiB, 800, snapshot, 21600000, false)).toBe(true);
  expect(checkpointDue(192 * MiB, 800, snapshot, 300000, true)).toBe(false);
  expect(checkpointDue(192 * MiB, 800, snapshot, 300000, false)).toBe(true);
  expect(checkpointDue(256 * MiB, 800, snapshot, 0, true)).toBe(true);
  expect(checkpointDue(MiB, 65536, snapshot, 0, true)).toBe(true);
  expect(checkpointDue(64 * MiB, 800, 0, 0, false)).toBe(true);
});
