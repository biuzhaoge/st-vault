import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { startFixture } from './support/fixture.mjs';
import { dragRecordedTimeline, showRecordedTimeline } from './support/recorded-timeline.mjs';

// Keep admission and disk work independently controllable. All records belong to this fixture.
const submit = Promise.withResolvers(),
  worker = Promise.withResolvers();
const fixture = await startFixture({
  archiveBeforeMidnight: true,
  beforeDeletionPrepare: () => worker.promise,
});
let browser;
try {
  const history = await fixture.seedSnapshotHistory();
  browser = await chromium.launch({
    executablePath: process.env.STV_QA_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await page.goto('http://127.0.0.1:10085');
  await page.getByLabel('6 位 PIN', { exact: true }).fill('012345');
  const rowSelector = `.track-row[data-subject-id="${fixture.info.subjectId}"]`;
  const row = page.locator(rowSelector);
  const lane = await showRecordedTimeline(page, row, {
    archiveStart: history.fromMs,
    archiveEnd: history.toMs,
  });
  await dragRecordedTimeline(page, lane);
  const cards = page.locator('.snapshot-cell button[data-unit-index][data-favorite-ready="true"]');
  await cards.first().waitFor();
  const favorite = await page.locator('.snapshot-cell').first().getAttribute('data-key');
  await cards.first().dblclick();
  await row.locator('.track-clip[data-favorite="true"]').waitFor();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('.snapshot-pages output')?.textContent === '2 / 3' &&
      document.querySelector('.snapshot-cell button[data-unit-index]')?.dataset.favoriteReady ===
        'true',
  );
  await page
    .locator('.snapshot-actions')
    .getByRole('button', { name: '删除所有非喜欢', exact: true })
    .click();
  const confirm = page.getByRole('button', { name: '确认删除', exact: true });
  await page.route('**/deletion-intents', async (route) => {
    await submit.promise;
    await route.continue();
  });
  // Sample the directory on the first animation frame after a genuine confirmation click.
  await confirm.evaluate((button, selector) => {
    button.addEventListener(
      'click',
      () => {
        const start = performance.now();
        requestAnimationFrame(() => {
          const lane = document.querySelector(selector);
          window.__deletionPaint = {
            ms: Math.round(performance.now() - start),
            pending: !!lane.querySelector('[data-deletion-pending="true"]'),
            favorite: !!lane.querySelector('[data-favorite="true"]'),
          };
        });
      },
      { once: true, capture: true },
    );
  }, rowSelector);
  const receipt = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/deletion-intents'),
  );
  await confirm.click();
  await page.waitForFunction(() => window.__deletionPaint);
  const first = await page.evaluate(() => window.__deletionPaint);
  console.log('deletion-first-frame', JSON.stringify(first));
  // Always release the network gate, including when running against older builds for comparison.
  submit.resolve();
  assert.equal((await receipt).status(), 202);
  const admittedAt = performance.now();
  await row.locator('.track-clip[data-favorite="true"]').waitFor();
  await page.waitForFunction(
    (selector) => {
      const lane = document.querySelector(selector);
      const favorite = lane?.querySelector('.track-clip[data-favorite="true"]');
      // A single protected unit must not keep a full 15-minute tile colored.
      return (
        favorite &&
        Number.parseFloat(favorite.style.width) < 0.5 &&
        !lane.querySelector('.track-clip:not([data-favorite="true"])')
      );
    },
    rowSelector,
    { timeout: 8000 },
  );
  const reconciledMs = Math.round(performance.now() - admittedAt);
  await page.waitForFunction((id) => {
    const cells = document.querySelectorAll('.snapshot-cell');
    return cells.length === 1 && cells[0].dataset.key === id;
  }, favorite);
  assert(
    first.pending && first.favorite,
    'unverified off-page coverage and the existing favorite differ on the first frame',
  );
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      firstFrameMs: first.ms,
      receiptToSurvivorPaintMs: reconciledMs,
      physicalWorkerHeld: true,
    }),
  );
} finally {
  submit.resolve();
  worker.resolve();
  await browser?.close();
  await fixture.close();
}
