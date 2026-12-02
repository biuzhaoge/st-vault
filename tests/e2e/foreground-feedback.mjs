import { activeRequest } from './support/active-client.mjs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { startFixture } from './support/fixture.mjs';
import { holdPlayerControls } from './support/player-chrome.mjs';

// Hold responses across real pointer/keyboard input. The shared clock and changes are
// dispatched explicitly so an unrelated heartbeat cannot repair a stale state first.
const fixture = await startFixture();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.STV_QA_BROWSER_EXECUTABLE });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('ready')));
      }
      close() {}
    };
  });
  const origin = 'http://127.0.0.1:' + fixture.info.port;
  const issues = [];
  page.on('pageerror', (error) => issues.push(error.message));
  const change = (topic) =>
    page.evaluate((name) => {
      window.dispatchEvent(new CustomEvent('stv-sync', { detail: [name] }));
    }, topic);
  const painted = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  await page.goto(origin);
  await page.getByLabel('6 位 PIN', { exact: true }).fill('012345');
  const record = page.locator('.track-table .record-button');
  await record.first().waitFor();
  const roster = await (await activeRequest(page, 'GET', origin + '/api/subjects')).json();
  const heldRoster = Promise.withResolvers();
  const firstRoster = Promise.withResolvers();
  let reads = 0;
  await page.route('**/api/subjects', async (route) => {
    const body = JSON.stringify(roster);
    if (++reads === 1) {
      firstRoster.resolve();
      await heldRoster.promise;
    }
    await route.fulfill({ body, contentType: 'application/json' });
  });
  await page.route('**/api/subjects/*/policy', async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2));
    const row = roster.find((r) => r.id === id);
    row.autoRecord = route.request().postDataJSON().autoRecord;
    await route.fulfill({ json: row });
  });
  await change('subjects');
  await firstRoster.promise;
  for (let i = 0; i < 4; i++) {
    const toggle = record.nth(i);
    const initial = await toggle.getAttribute('aria-checked');
    await toggle.click();
    await page.waitForFunction(
      ([button, before]) => !button.disabled && button.getAttribute('aria-checked') !== before,
      [await toggle.elementHandle(), initial],
    );
  }
  const refreshed = page.waitForResponse((r) => r.url() === origin + '/api/subjects' && reads > 1);
  heldRoster.resolve();
  await refreshed;
  // A queued full-roster read after this burst is observable when the previous one returns.
  await page.waitForTimeout(250);
  if (reads !== 2)
    issues.push(`four recording receipts caused ${reads - 1} follow-up roster reads`);

  const settings = page.getByRole('button', { name: '设置', exact: true });
  await settings.click();
  const retention = page.getByRole('spinbutton', { name: /录像保留天数/ });
  await retention.waitFor();
  const savedDays = Number(await retention.inputValue()) === 17 ? '18' : '17';
  const oldSystem = Promise.withResolvers();
  const sendSystem = Promise.withResolvers();
  let delayed = false;
  await page.route('**/api/system', async (route) => {
    if (delayed) return route.continue();
    delayed = true;
    const response = await route.fetch();
    oldSystem.resolve();
    await sendSystem.promise;
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fixture-held': '1' } });
  });
  await change('system');
  await oldSystem.promise;
  await retention.fill(savedDays);
  await page.getByRole('button', { name: '保存运行设置', exact: true }).click();
  await page.getByText('设置已保存', { exact: true }).waitFor();
  await painted();
  const delivered = page.waitForResponse((r) => r.headers()['x-fixture-held'] === '1');
  sendSystem.resolve();
  await delivered;
  await painted();
  if ((await retention.inputValue()) !== savedDays)
    issues.push('a slower system read overwrote the acknowledged settings');
  await settings.click();

  await page
    .locator(`.track-row[data-subject-id="${fixture.info.subjectId}"] .subject-preview`)
    .click();
  await holdPlayerControls(page);
  const cdn = page.getByRole('button', { name: '视频 CDN', exact: true });
  await cdn.focus();
  await cdn.press('Enter');
  const choice = page.locator('.routing-item').filter({ hasText: 'doppiocdn.org' });
  await choice.waitFor();
  const selected = Promise.withResolvers();
  const saveRoute = Promise.withResolvers();
  const staleRoutes = Promise.withResolvers();
  const sendRoutes = Promise.withResolvers();
  await page.route('**/api/network/routes', async (route) => {
    if (route.request().method() === 'PUT') {
      selected.resolve();
      await saveRoute.promise;
      return route.continue();
    }
    const response = await route.fetch();
    staleRoutes.resolve();
    await sendRoutes.promise;
    await route.fulfill({ response, headers: { ...response.headers(), 'x-fixture-held': '2' } });
  });
  await choice.click();
  await selected.promise;
  if ((await choice.getAttribute('aria-busy')) !== 'true')
    issues.push('chosen CDN has no pending state');
  await change('system');
  await staleRoutes.promise;
  saveRoute.resolve();
  await page.waitForFunction(
    (node) => node.getAttribute('aria-pressed') === 'true',
    await choice.elementHandle(),
  );
  const routeDelivered = page.waitForResponse((r) => r.headers()['x-fixture-held'] === '2');
  sendRoutes.resolve();
  await routeDelivered;
  await painted();
  if ((await choice.getAttribute('aria-pressed')) !== 'true')
    issues.push('an older probe read reverted the accepted CDN');
  await page.keyboard.press('Escape');

  await holdPlayerControls(page);
  const keys = page.getByRole('button', { name: '密钥', exact: true });
  let keyReads = 0;
  let key = null;
  await page.route('**/api/keys/current', (route) => {
    if (route.request().method() === 'PUT') key = route.request().postDataJSON();
    else keyReads++;
    return route.fulfill({
      json: { keyCount: Number(!!key), key, status: 'pending', checking: false },
    });
  });
  await keys.focus();
  await keys.press('Enter');
  await page.getByText('请先粘贴导入密钥', { exact: true }).waitFor();
  const oldCount = Promise.withResolvers();
  const sendCount = Promise.withResolvers();
  await page.route(origin + '/api/keys', async (route) => {
    oldCount.resolve();
    await sendCount.promise;
    await route.fulfill({ json: { keyCount: 0 }, headers: { 'x-fixture-held': '3' } });
  });
  await change('keys');
  await oldCount.promise;
  await page.locator('.key-tools input').fill('fixture:synthetic');
  await page.getByRole('button', { name: '添加密钥', exact: true }).click();
  await page.locator('.key-tool.has-keys').waitFor({ state: 'attached' });
  const deliveredCount = page.waitForResponse((r) => r.headers()['x-fixture-held'] === '3');
  sendCount.resolve();
  await deliveredCount;
  await painted();
  if (!(await page.locator('.key-tool.has-keys').count()))
    issues.push('a stale key count erased the saved-key indicator');
  const beforeHidden = keyReads;
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(5200);
  if (keyReads !== beforeHidden) issues.push('a hidden key panel kept polling');
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.keyboard.press('Escape');
  await page.locator('.account-tool .tool-trigger').click();
  await page.getByLabel('Cookies', { exact: true }).fill('session=synthetic-foreground');
  const oldMembership = Promise.withResolvers();
  const sendMembership = Promise.withResolvers();
  let membershipReads = 0;
  await page.unroute('**/api/subjects');
  await page.route('**/api/subjects', async (route) => {
    const first = ++membershipReads === 1;
    const response = await route.fetch();
    if (first) {
      oldMembership.resolve();
      await sendMembership.promise;
    }
    await route.fulfill({ response });
  });
  await change('subjects');
  await oldMembership.promise;
  await page.getByRole('button', { name: '连接并同步', exact: true }).click();
  await page.getByRole('button', { name: '更换 Cookies', exact: true }).waitFor();
  const membershipDelivered = page.waitForResponse((r) => r.url() === origin + '/api/subjects');
  sendMembership.resolve();
  await membershipDelivered;
  await page.waitForTimeout(250);
  if (membershipReads !== 2) issues.push('the account receipt reused an outdated roster');
  assert.deepEqual(issues, []);
  console.log(
    '[qa] Foreground receipts survive stale reads, batched writes share a roster reload, and hidden key panels stop reading.',
  );
} finally {
  await browser?.close();
  await fixture.close();
}
