import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { activeRequest, clientHeaders } from './support/active-client.mjs';
import { startFixture } from './support/fixture.mjs';

const fixture = await startFixture();
const origin = 'http://127.0.0.1:' + fixture.info.port;
const pin = (page) => page.getByLabel('6 位 PIN', { exact: true });
const displaced = (page) => page.getByRole('heading', { name: '此标签页已下线', exact: true });
const row = '.track-row[data-subject-id="' + fixture.info.subjectId + '"]';
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.STV_QA_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
  });
  const options = { viewport: { width: 1440, height: 900 } };
  const firstDevice = await browser.newContext(options);
  const secondDevice = await browser.newContext(options);
  const errors = [];
  for (const context of [firstDevice, secondDevice])
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)));
  const original = await firstDevice.newPage();
  await original.goto(origin);
  await pin(original).fill('012345');
  await original.locator(row).waitFor();
  const filters = (page) => page.locator('.subject-filters button[aria-pressed="true"]');
  const defaultFilters = await filters(original).allTextContents();
  assert.equal(defaultFilters.length, 1);
  await original.locator('.subject-filters button').filter({ hasText: '离线' }).click();
  assert.equal(await filters(original).count(), 2);
  const opened = original.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith('/live') && r.request().method() === 'POST' && r.ok(),
  );
  await original.locator(row + ' .subject-preview').click();
  const stream = await (await opened).json();
  await original.waitForFunction(
    () => document.querySelector('.studio-viewer video')?.currentTime > 0,
  );
  // window.open also copies sessionStorage from the opener, like a duplicated tab.
  const popup = firstDevice.waitForEvent('page');
  await original.evaluate(() => {
    window.open(location.href, '_blank');
  });
  const next = await popup;
  await next.locator(row).waitFor();
  await displaced(original).waitFor({ timeout: 9000 });
  assert.equal(await original.locator('.app-shell, video').count(), 0);
  assert.equal(await next.locator('.track-row.selected, .monitor-wall, video').count(), 0);
  assert.deepEqual(await filters(next).allTextContents(), defaultFilters);
  const prior = await clientHeaders(original);
  const current = await clientHeaders(next);
  assert.notEqual(prior['x-stv-client'], current['x-stv-client']);
  assert.equal((await next.request.get(origin + '/api/subjects')).status(), 401);
  assert.equal((await activeRequest(original, 'GET', '/api/subjects')).status(), 401);
  assert.equal((await activeRequest(original, 'POST', '/api/logout')).status(), 401);
  assert.equal((await activeRequest(next, 'GET', '/api/subjects')).status(), 200);
  const oldMedia = await original.request.get(new URL(stream.manifestUrl, origin).href);
  assert.equal(oldMedia.status(), 401);
  await original.reload();
  await displaced(original).waitFor();
  await original.bringToFront();
  assert.equal((await activeRequest(next, 'GET', '/api/subjects')).status(), 200);

  const policy = '/api/subjects/' + encodeURIComponent(fixture.info.subjectId) + '/policy';
  assert.equal(
    (await activeRequest(next, 'PATCH', policy, { data: { autoRecord: true } })).status(),
    200,
  );
  await next.waitForFunction(async (id) => {
    const response = await fetch('/api/subjects', {
      headers: { 'x-stv-client': history.state.stvClient },
    });
    return (await response.json()).some(
      (subject) => subject.id === id && subject.captureState === 'CAPTURING',
    );
  }, fixture.info.subjectId);
  const other = await secondDevice.newPage();
  await other.goto(origin);
  await pin(other).fill('999999');
  await other.getByText('PIN 不正确，请检查后重试。', { exact: true }).waitFor();
  assert.equal((await activeRequest(next, 'GET', '/api/subjects')).status(), 200);
  await pin(other).fill('012345');
  await other.locator(row).waitFor();
  await displaced(next).waitFor({ timeout: 9000 });
  assert.equal(await other.locator('.track-row.selected, .monitor-wall, video').count(), 0);
  const rows = await (await activeRequest(other, 'GET', '/api/subjects')).json();
  assert.equal(
    rows.find((subject) => subject.id === fixture.info.subjectId).captureState,
    'CAPTURING',
  );
  await firstDevice.setOffline(true);
  await firstDevice.setOffline(false);
  await next.bringToFront();
  await displaced(next).waitFor();
  assert.equal((await activeRequest(next, 'GET', '/api/subjects')).status(), 401);
  // A device can miss the end-of-session event entirely while it has no network.
  const claims = [];
  other.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/session/claim') claims.push(r.method());
  });
  await secondDevice.setOffline(true);
  await pin(next).fill('012345');
  await next.locator(row).waitFor();
  await secondDevice.setOffline(false);
  await other.bringToFront();
  await pin(other).waitFor({ timeout: 9000 });
  assert.equal(await other.locator('.app-shell, video').count(), 0);
  assert.deepEqual(claims, [], 'A returning document only verifies its ownership');
  assert.equal((await activeRequest(next, 'GET', '/api/subjects')).status(), 200);
  assert.deepEqual(errors, []);
  console.log(
    '[qa] Same-browser tab and cross-device takeovers retired the old media and preserved recording. Failed PIN, refresh and reconnection kept the active owner.',
  );
} finally {
  await browser?.close();
  await fixture.close();
}
