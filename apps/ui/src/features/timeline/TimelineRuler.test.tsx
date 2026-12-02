import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { TimelineRuler } from './TimelineRuler';
import { DAY_MS } from './range-control';

it('centers dates within each day and keeps the date and hour labels in one ruler scene', () => {
  const from = Date.UTC(2026, 10, 4, 16);
  const html = renderToStaticMarkup(
    <TimelineRuler fromMs={from} toMs={from + 2 * DAY_MS} nowMs={from + DAY_MS} />,
  );
  expect(html).toMatch(/class="ruler-date"[^>]*style="left:25%;width:\d+px"/);
  expect(html).toMatch(/class="ruler-date"[^>]*style="left:75%;width:\d+px"/);
  expect(html).toContain('昨天');
  expect(html).toContain('今天');
  for (const level of ['day', 'hour']) expect(html).toContain(`ruler-division division-${level}`);
  expect(html).toContain('class="ruler-hour"');
});

it.each([
  ['day', 'hour', 0],
  ['hour', 'day', DAY_MS / 2],
] as const)(
  'uses actual %s / %s calendar divisions at viewport ends without fixed borders',
  (start, end, offset) => {
    const from = Date.UTC(2026, 10, 4, 16) + offset;
    const html = renderToStaticMarkup(<TimelineRuler fromMs={from} toMs={from + DAY_MS / 2} />);
    expect(html).not.toContain('ruler-boundary');
    expect(html).toContain(`class="ruler-division division-${start}" data-window-edge="start"`);
    expect(html).toContain(`class="ruler-division division-${end}" data-window-edge="end"`);
  },
);
