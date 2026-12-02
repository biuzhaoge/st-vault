import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { startFixture } from './support/fixture.mjs';

const fixture = await startFixture();
let browser;
try {
  const origin = `http://127.0.0.1:${fixture.info.port}`;
  browser = await chromium.launch({
    executablePath: process.env.STV_QA_BROWSER_EXECUTABLE,
    channel: process.env.STV_QA_BROWSER_CHANNEL,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.addInitScript(() => {
    window.timelineChanges = 0;
    window.clockTicks = 0;
    window.addEventListener('stv-clock', () => window.clockTicks++);
    window.addEventListener('stv-sync', ({ detail }) => {
      if ((Array.isArray(detail) ? detail : detail.topics).includes('timeline'))
        window.timelineChanges++;
    });
  });
  const path = (url) => new URL(url).pathname;
  let deletionReads = 0,
    systemReads = 0;
  const batches = [];
  page.on('request', (request) => {
    if (path(request.url()) === '/api/media-deletions') deletionReads++;
    if (path(request.url()) === '/api/system') systemReads++;
    if (path(request.url()) === '/api/workbench')
      batches.push(new URL(request.url()).searchParams.get('ids').split(','));
  });
  const responseFor = (route) =>
    page.waitForResponse((response) => path(response.url()) === route && response.ok());
  const systemRead = () => responseFor('/api/system');
  const expectQuietClocks = async () => {
    const before = systemReads;
    const ticks = await page.evaluate(() => window.clockTicks);
    await page.waitForFunction((n) => window.clockTicks >= n + 2, ticks);
    await page.waitForTimeout(150);
    assert.equal(systemReads, before, 'a closed status panel skips routine clock reads');
  };
  const refreshSystem = () =>
    page.evaluate(() => window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['system'] })));
  await page.goto(origin);
  const initial = systemRead();
  await page.getByLabel('6 位 PIN', { exact: true }).fill('012345');
  const initialStatus = await initial;
  assert.equal(initialStatus.request().headers()['x-stv-system-view'], 'summary');
  assert.deepEqual((await initialStatus.json()).deletionJobs, []);
  await page.locator('.track-row').first().waitFor();
  await expectQuietClocks();
  assert.equal(deletionReads, 0, 'the system snapshot covers steady-state deletion reads');

  const offscreen = 'stripchat:299';
  assert(!batches.flat().includes(offscreen), 'the fixture subject must be outside the viewport');
  batches.length = 0;
  const before = await page.evaluate(() => window.timelineChanges);
  await fixture.renewPublicObservation(offscreen);
  await page.waitForFunction((count) => window.timelineChanges > count, before);
  // Allow the 80 ms invalidation batch to drain before sampling the absence of a read.
  await page.waitForTimeout(400);
  assert.deepEqual(batches, [], 'an offscreen renewal leaves the current rows alone');

  const visible = await page.locator('.track-row').first().getAttribute('data-subject-id');
  assert(visible, 'the fixture must have a visible public subject');
  const renewalResponses = [];
  const trackRenewal = (response) => {
    if (path(response.url()) === '/api/workbench') renewalResponses.push(response);
  };
  page.on('response', trackRenewal);
  const ready = page.waitForResponse(async (response) => {
    if (path(response.url()) !== '/api/workbench' || !response.ok()) return false;
    const { rows } = await response.json();
    return (
      rows.length === 1 &&
      rows[0].subjectId === visible &&
      !(rows[0].refreshRanges ?? rows[0].pendingRanges)?.length
    );
  });
  await fixture.renewPublicObservation(visible);
  await ready;
  await page.waitForTimeout(400);
  page.off('response', trackRenewal);
  assert.deepEqual(
    batches,
    renewalResponses.map(() => [visible]),
    'a renewal only requests its visible subject',
  );
  const states = await Promise.all(
    renewalResponses.map(async (response) => {
      assert.equal(response.status(), 200);
      const { rows } = await response.json();
      assert.deepEqual(
        rows.map((row) => row.subjectId),
        [visible],
      );
      return !!(rows[0].refreshRanges ?? rows[0].pendingRanges)?.length;
    }),
  );
  // Every extra read must follow a cold or stale tile that explicitly requests refreshing.
  assert.deepEqual(
    states,
    states.map((_, i) => i < states.length - 1),
    'stop after the first ready response',
  );

  const missingInventory = async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    await route.fulfill({ response, json: { ...status, deletionJobs: null } });
  };
  await page.route('**/api/system', missingInventory);
  const fallback = responseFor('/api/media-deletions');
  await refreshSystem();
  assert.deepEqual(await (await fallback).json(), []);
  await page.unroute('**/api/system', missingInventory);
  const restored = systemRead();
  await refreshSystem();
  assert.deepEqual((await (await restored).json()).deletionJobs, []);
  const afterRecovery = deletionReads;
  await expectQuietClocks();
  assert.equal(deletionReads, afterRecovery, 'recovery returns to a single status read');
  const details = page.waitForResponse(
    (response) =>
      path(response.url()) === '/api/system' &&
      !response.request().headers()['x-stv-system-view'] &&
      response.ok(),
  );
  await page.locator('.header-tools .tool-trigger').nth(1).click();
  assert.ok(Array.isArray((await (await details).json()).retryableTargets));
  console.log('[qa] Shared deletion inventory, fallback and scoped timeline reads passed');
} finally {
  try {
    await browser?.close();
  } finally {
    await fixture.close();
  }
}
