import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { TimeRangeControl } from './TimeRangeControl';
import { DAY_MS } from './range-control';
import { setLanguage } from '../../shared/lib/i18n';

it.each([
  [1, '1天'],
  [2, '2天'],
  [7, '7天'],
])('labels a %s-day window on its slider', (days, label) => {
  const fromMs = Date.UTC(2026, 10, 1);
  const html = renderToStaticMarkup(
    <TimeRangeControl
      fromMs={fromMs}
      toMs={fromMs + Number(days) * DAY_MS}
      timelineStartMs={fromMs - 30 * DAY_MS}
      nowMs={fromMs + 10 * DAY_MS}
      onMove={() => undefined}
      onChange={() => undefined}
    />,
  );
  expect(html).toContain(`<span class="view-position-span">${label}</span>`);
});
it('uses compact English units on the same slider', async () => {
  try {
    await setLanguage('en');
    const fromMs = Date.UTC(2026, 10, 1);
    const html = renderToStaticMarkup(
      <TimeRangeControl
        fromMs={fromMs}
        toMs={fromMs + DAY_MS}
        timelineStartMs={fromMs - 30 * DAY_MS}
        nowMs={fromMs + 10 * DAY_MS}
        onMove={() => undefined}
        onChange={() => undefined}
      />,
    );
    expect(html).toContain('<span class="view-position-span">1d</span>');
  } finally {
    await setLanguage('zh-CN');
  }
});

it.each([
  ['yesterday', -DAY_MS, 0, false],
  ['today', 0, 1, true],
] as const)(
  'positions the %s window against the full-day rail even before noon',
  (_, offset, travel, atEnd) => {
    const today = Date.UTC(2026, 10, 4, 16);
    const html = renderToStaticMarkup(
      <TimeRangeControl
        fromMs={today + offset}
        toMs={today + offset + DAY_MS}
        timelineStartMs={today - DAY_MS}
        nowMs={today + 3600000}
        onMove={() => undefined}
        onChange={() => undefined}
      />,
    );
    expect(html.includes('aria-label="后一天" disabled=""')).toBe(atEnd);
    expect(html).toContain('width:min(100%, max(var(--view-window-min-width), 50%))');
    expect(html.match(/class="view-position-ridges"/g)).toHaveLength(2);
    expect(html).toContain(
      `left:calc((100% - min(100%, max(var(--view-window-min-width), 50%))) * ${travel})`,
    );
  },
);
