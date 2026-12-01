import { expect, it } from 'vitest';
import { MediaPressure } from './media-pressure.js';

it('shares slow writes and pending screenshot age with the metadata thread without polling', () => {
  let now = 50_000;
  const producer = new MediaPressure(() => now);
  const reader = new MediaPressure(() => now, structuredClone(producer.state));
  producer.observeCommit(50);
  expect(reader.busy()).toBe(false);
  producer.observeCommit(1000);
  expect(reader.busy()).toBe(true);
  now += 10_001;
  expect(reader.busy()).toBe(false);
  producer.setOldestScreenshot(now);
  expect(reader.busy()).toBe(false);
  now += 5000;
  expect(reader.busy()).toBe(true);
  producer.setOldestScreenshot(null);
  expect(reader.busy()).toBe(false);
});
