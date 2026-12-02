import assert from 'node:assert/strict';
import { holdPlayerControls } from './support/player-chrome.mjs';
import { controlInsets } from './support/control-layout.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { startFixture } from './support/fixture.mjs';

const fixture = await startFixture();
let browser;
const problems = [],
  checks = [];
const geometry = new Map();
let tasksRunning = true;
let siteFailures = 0;
const english = JSON.parse(await readFile('apps/ui/src/locales/en.json', 'utf8'));
const typography = (locator) =>
  locator.first().evaluate((node) => {
    const style = getComputedStyle(node);
    return [style.fontSize, style.lineHeight, style.fontWeight];
  });
const dividerAppearance = (locator) =>
  locator.evaluateAll((nodes) =>
    nodes.map((node) => {
      const style = getComputedStyle(node);
      const rules = ['::before', '::after'].map((side) => {
        const rule = getComputedStyle(node, side);
        return [rule.content, rule.height, rule.flexGrow, rule.backgroundColor];
      });
      return { alignment: [style.display, style.alignItems, style.columnGap], rules };
    }),
  );
try {
  browser = await chromium.launch({
    executablePath: process.env.STV_QA_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('pageerror', (error) => problems.push({ panel: 'runtime', issues: [error.message] }));
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
  );
  await page.goto('http://127.0.0.1:10085');
  const brand = await page.locator('.auth-card img').evaluate(async (image) => {
    await image.decode();
    const favicon = new Image();
    favicon.src = document.querySelector('link[rel="icon"]').href;
    await favicon.decode();
    return [image, favicon].map((asset) => {
      const canvas = document.createElement('canvas');
      canvas.width = asset.naturalWidth;
      canvas.height = asset.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(asset, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const alpha = pixels.filter((_, index) => index % 4 === 3);
      return {
        width: canvas.width,
        height: canvas.height,
        transparent: alpha.includes(0),
        opaque: alpha.includes(255),
      };
    });
  });
  assert.equal(brand[0].width, 88 * 3, 'the largest supported brand rendering has a 3x PNG');
  assert.equal(brand[1].width, 64, 'the favicon uses a separately sized image');
  for (const asset of brand) {
    assert.equal(asset.width, asset.height);
    assert(asset.transparent && asset.opaque, 'the original brand transparency is preserved');
  }
  for (const [width, height] of [
    [390, 844],
    [844, 390],
    [1024, 599],
    [768, 1024],
    [1800, 600],
  ]) {
    await page.setViewportSize({ width, height });
    await page.getByRole('heading', { name: '当前窗口尺寸不受支持' }).waitFor();
    assert.equal(
      await page.locator('.viewport-workspace').evaluate((node) => getComputedStyle(node).display),
      'none',
    );
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByLabel('6 位 PIN', { exact: true }).fill('012345');
  await page.locator('.track-row').first().waitFor();
  const syntheticName = 'synthetic-layout-fixture';
  const syntheticKey = '0123456789abcdef'.repeat(4);
  await page.route('**/api/keys/current', (route) =>
    route.fulfill({
      json: {
        key: { name: syntheticName, value: syntheticKey },
        status: 'usable',
        checking: false,
        keyCount: 1,
      },
    }),
  );
  await page.route('**/api/network/routes', async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    data.sites.probing = true;
    data.sites.probeProgress = { completed: 12, total: 34 };
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/system', async (route) => {
    const response = await route.fetch(),
      data = await response.json(),
      now = Date.now();
    data.backgroundTasks = [
      { id: 'capture-status', group: 'sync', state: 'running', processed: 121, total: 300 },
      {
        id: 'account-list',
        group: 'sync',
        state: 'waiting',
        nextRunAtMs: now + 5000,
        accountRoster: { favoritesIndexCount: 132, pendingProfileCount: 4 },
      },
      {
        id: 'cover-sync',
        group: 'sync',
        state: 'retrying',
        error: 'cover_refresh_partial',
        consecutiveFailures: 1,
        lastSuccessAtMs: now - 10000,
      },
      {
        id: 'avatar-sync',
        group: 'sync',
        state: 'retrying',
        error: 'avatar_refresh_partial',
        consecutiveFailures: 2,
        nextRunAtMs: now + 30000,
      },
      {
        id: 'site-access',
        group: 'sync',
        state: siteFailures ? 'error' : 'running',
        error: siteFailures ? 'site_unavailable' : null,
        consecutiveFailures: siteFailures,
        processed: 12,
        total: 34,
        target: 'aznudelive.com',
        detail: 'account-bound',
      },
      {
        id: 'archive-index',
        group: 'processing',
        state: 'running',
        processed: 4096,
        detail: 'index-batches',
      },
      {
        id: 'orphan-sweep',
        group: 'processing',
        state: 'idle',
        processed: 3000,
        detail: 'checked-files',
      },
      { id: 'snapshots', group: 'processing', state: 'running', processed: 129, pending: 963 },
      {
        id: 'snapshot-maintenance',
        group: 'processing',
        state: 'waiting',
        detail: 'bounded-audit',
      },
      {
        id: 'deletion',
        group: 'processing',
        state: 'paused',
        pending: 12,
        error: 'deletion_retry',
      },
      { id: 'disk-check', group: 'protection', state: 'idle', lastSuccessAtMs: now },
      { id: 'retention', group: 'protection', state: 'disabled' },
      {
        id: 'integrity-scan',
        group: 'protection',
        state: 'idle',
        processed: 16,
        nextRunAtMs: now + 60000,
      },
      { id: 'run-heartbeat', group: 'protection', state: 'idle', lastSuccessAtMs: now },
      { id: 'client-sync', group: 'sync', state: 'waiting', nextRunAtMs: now + 5000 },
    ];
    data.retryableTargets = [
      ...new Set([...(data.retryableTargets ?? []), 'cover-sync', 'avatar-sync', 'site-access']),
    ];
    data.capturedAtMs = now;
    if (!tasksRunning)
      data.backgroundTasks = data.backgroundTasks.map((task) =>
        task.state === 'running' ? { ...task, state: 'idle' } : task,
      );
    data.ingress = { subjects: 128, retainedBytes: 256 * 1024 ** 2, maxBytes: 1024 ** 3 };
    data.capture = {
      ...data.capture,
      active: 128,
      starting: tasksRunning ? 3 : 0,
      retrying: tasksRunning ? 2 : 0,
    };
    data.disk = { freeBytes: 7 * 1024 ** 3, totalBytes: 10 * 1024 ** 3, lowSpace: false };
    await route.fulfill({ response, json: data });
  });
  for (const language of ['zh-CN', 'en']) {
    await page.evaluate((value) => localStorage.setItem('stv-language', value), language);
    await page.reload();
    await page.locator('.track-row').first().waitFor();
    for (const width of [1280, 1024, 768]) {
      await page.setViewportSize({ width, height: 720 });
      const directory = await page.evaluate(() => {
        const label = document.querySelector('.track-label');
        const cell = label.getBoundingClientRect();
        const coverCell = label.querySelector('.track-cover-cell');
        const bounds = coverCell.getBoundingClientRect();
        const cover = coverCell.querySelector('.track-cover-wrap').getBoundingClientRect();
        const style = getComputedStyle(coverCell);
        const gaps = [
          cover.left - bounds.left - parseFloat(style.borderLeftWidth),
          bounds.right - cover.right - parseFloat(style.borderRightWidth),
          cover.top - bounds.top - parseFloat(style.borderTopWidth),
          bounds.bottom - cover.bottom - parseFloat(style.borderBottomWidth),
        ];
        const filters = [...document.querySelectorAll('.subject-filters button')].map((button) => {
          const name = [...button.querySelectorAll('.filter-label,.filter-label-compact')]
            .find((label) => label.getClientRects().length)
            ?.getBoundingClientRect();
          const count = button.querySelector('.filter-count')?.getBoundingClientRect();
          const bounds = button.getBoundingClientRect();
          const stacked = getComputedStyle(button).flexDirection === 'column';
          return Boolean(
            name &&
            name.left >= bounds.left &&
            name.right <= bounds.right &&
            (!count ||
              (count.left >= bounds.left &&
                count.right <= bounds.right &&
                (stacked
                  ? count.top >= name.bottom - 1 && count.bottom <= bounds.bottom
                  : count.left >= name.right &&
                    Math.abs(count.top + count.height / 2 - name.top - name.height / 2) < 1))),
          );
        });
        const account = document.querySelector('.directory').getBoundingClientRect();
        const filterBar = document.querySelector('.subject-filters').getBoundingClientRect();
        const navigation = document.querySelector('.time-control-row').getBoundingClientRect();
        const rightButton = document.querySelector('.day-step:last-child').getBoundingClientRect();
        const header = document.querySelector('.track-header-viewport').getBoundingClientRect();
        const ruler = document
          .querySelector('.time-ruler-row .timeline-ruler')
          .getBoundingClientRect();
        const lane = label.nextElementSibling.getBoundingClientRect();
        return {
          gaps,
          width: cell.width,
          filters,
          headerWidth: account.width,
          placement:
            filterBar.left >= account.right &&
            navigation.left >= filterBar.right &&
            rightButton.right <= header.right + 1 &&
            Math.abs(lane.left - ruler.left) < 1,
          headerHeight: document.querySelector('.arrangement-controls').getBoundingClientRect()
            .height,
        };
      });
      const [leadingGap, ...coverInsets] = directory.gaps;
      assert(
        Math.abs(leadingGap) < 0.75 && Math.max(...coverInsets) - Math.min(...coverInsets) < 0.75,
        `The cover should start at the number column and keep even insets elsewhere: ${JSON.stringify(directory)}`,
      );
      assert(
        directory.width < 150 && Math.abs(directory.width - directory.headerWidth) < 0.5,
        'The compact directory header and subject cells must share their derived width',
      );
      assert(directory.headerHeight <= 91.5, 'The control strip keeps the desktop header height');
      assert(directory.placement, JSON.stringify(directory));
      assert(
        directory.filters.every(Boolean),
        'Filter labels and counts must fit on the same line',
      );
      checks.push({ language, viewportWidth: width, directory });
      const accountInsets = await page.locator('.account-tool .tool-trigger').evaluate((button) => {
        const bounds = button.getBoundingClientRect();
        const avatar = button.querySelector('.account-trigger-avatar').getBoundingClientRect();
        const name = button.querySelector('.account-trigger-name').getBoundingClientRect();
        return [
          Math.min(name.left, avatar.left) - bounds.left,
          bounds.right - Math.max(name.right, avatar.right),
        ];
      });
      assert(
        accountInsets.every((gap) => gap >= 2 && gap <= 10),
        `Account inset: ${accountInsets}`,
      );
      assert(
        Math.abs(accountInsets[0] - accountInsets[1]) <= 1,
        'Account contents share the pill center',
      );
      for (const button of await page
        .locator('.header-tools button, .subject-filters button, .monitor-wall-trigger')
        .all()) {
        const { start, end, height } = await button.evaluate(controlInsets);
        assert(
          Math.abs(start - end) <= 1 && start >= 0 && end <= 12 && height >= 24,
          `${language} ${width} ${await button.innerText()}: ${start} / ${end}`,
        );
      }
      const sizes = await page.evaluate(() =>
        Object.fromEntries(
          [
            '.header-tools',
            '.header-tools .tool-trigger',
            '.logout-button',
            '.record-button',
            '.subject-filters',
            '.snapshot-pages',
            '.snapshot-actions button',
            '.player-picture',
            '.track-header-viewport',
          ].map((selector) => {
            const rect = document.querySelector(selector)?.getBoundingClientRect();
            return [selector, rect ? { width: rect.width, height: rect.height } : null];
          }),
        ),
      );
      for (const [selector, size] of Object.entries(sizes)) {
        const key = `${width}:${selector}`;
        // Media and time tracks stay in place. Pills fit the translated label.
        const axes = ['.record-button', '.player-picture', '.track-header-viewport'].includes(
          selector,
        )
          ? ['width', 'height']
          : ['height'];
        if (language === 'zh-CN') geometry.set(key, size);
        else if (
          size &&
          geometry.get(key) &&
          axes.some((axis) => Math.abs(size[axis] - geometry.get(key)[axis]) > 1)
        )
          problems.push({
            language,
            width,
            panel: selector,
            issues: [
              `language changes geometry: ${JSON.stringify(geometry.get(key))} -> ${JSON.stringify(size)}`,
            ],
          });
      }
      const headerIssue = await page.locator('.topbar').evaluate((node) => {
        const bar = node.getBoundingClientRect(),
          tools = node.querySelector('.header-tools').getBoundingClientRect();
        const mark = node.querySelector('.version-watermark');
        if (!mark || !/^v\d+\.\d+\.\d+$/.test(mark.textContent))
          return 'release version watermark missing';
        const bounds = mark.getBoundingClientRect();
        if (bounds.left < tools.right || bounds.right > bar.right || bar.right - bounds.right > 24)
          return 'version watermark is misplaced';
        return tools.right > bar.right + 1 || tools.bottom > bar.bottom + 1
          ? 'header controls outside the title bar'
          : null;
      });
      if (headerIssue) problems.push({ language, width, panel: 'header', issues: [headerIssue] });
      let menuChrome;
      const menuWidths = {};
      const sectionDividers = [];
      for (const [name, selector] of [
        ['settings', '.header-tool:nth-child(1) .tool-trigger'],
        ['status', '.header-tool:nth-child(2) .tool-trigger'],
        ['history', '.header-tool:nth-child(3) .tool-trigger'],
        ['account', '.directory .tool-trigger'],
        ['keys', '.key-tool .tool-trigger'],
        ['cdn', '.cdn-tool .tool-trigger'],
      ]) {
        await page.locator(selector).evaluate((node) => node.click());
        await page.locator('.toolbar-popover[data-state="open"]').waitFor();
        await page
          .locator('.toolbar-popover[data-state="open"] ')
          .evaluate((node) =>
            Promise.all(node.getAnimations().map((animation) => animation.finished)),
          );
        const chrome = await page
          .locator('.toolbar-popover[data-state="open"]')
          .evaluate((node) => {
            const header = node.querySelector('header');
            const title = getComputedStyle(header.querySelector('h2'));
            const body = getComputedStyle(node.querySelector('.panel-content'));
            const close = header.querySelector('.panel-close').getBoundingClientRect();
            return {
              radius: getComputedStyle(node).borderRadius,
              headerHeight: header.offsetHeight,
              titleSize: title.fontSize,
              titleWeight: title.fontWeight,
              bodyPadding: body.padding,
              closeWidth: close.width,
              hasIcon: Boolean(header.querySelector('.panel-header-icon svg')),
            };
          });
        assert(chrome.hasIcon, `${name} must use the shared menu title icon`);
        if (menuChrome) assert.deepEqual(chrome, menuChrome, `${name} menu geometry`);
        else menuChrome = chrome;
        for (const button of await page
          .locator(
            '.toolbar-popover[data-state="open"] :is(.panel-actions, .panel-inline-form) > button',
          )
          .all()) {
          const { start, end } = await button.evaluate(controlInsets);
          assert(
            Math.abs(start - end) <= 1 && start >= 0 && end <= 12,
            `${name} / ${await button.innerText()}: ${start} / ${end}`,
          );
        }
        if (name === 'settings') {
          const settings = page.locator('.runtime-settings');
          for (const selector of ['.language-setting > span', '.field > span'])
            assert.deepEqual(await typography(settings.locator(selector)), ['12px', '18px', '500']);
          assert.deepEqual(await typography(settings.locator('.panel-section > h3')), [
            '11px',
            '16px',
            '550',
          ]);
          sectionDividers.push(
            ...(await dividerAppearance(settings.locator('.panel-section > h3'))),
          );
          assert.ok(
            await settings
              .locator(':scope > form')
              .evaluateAll((forms) =>
                forms.every((form) => getComputedStyle(form).borderTopWidth === '0px'),
              ),
          );
          assert.equal(
            await settings
              .locator('.panel-section')
              .first()
              .evaluate((node) => getComputedStyle(node).rowGap),
            '6px',
          );
        }
        if (name === 'history') {
          const event = page.locator('.history-event-line').first();
          await event.waitFor();
          assert.deepEqual((await typography(event.locator('.event-description'))).slice(0, 2), [
            '12px',
            '18px',
          ]);
          assert.equal(await event.evaluate((node) => node.getBoundingClientRect().height), 30);
          const date = page.locator('.history-day').first();
          await date.waitFor();
          const [sample] = await dividerAppearance(date);
          assert.deepEqual(sample.alignment, ['flex', 'center', '9px']);
          assert.deepEqual(
            sample.rules.map((rule) => rule.slice(0, 3)),
            [
              ['""', '1px', '1'],
              ['""', '1px', '1'],
            ],
          );
          assert.ok(sectionDividers.length >= 5);
          for (const divider of sectionDividers) assert.deepEqual(divider, sample);
        }
        if (name === 'account')
          await page.locator('.routing-item').filter({ hasText: 'primetime-cams.live' }).click();
        if (name === 'keys') {
          const identity = page.locator('.key-tools .panel-identity');
          const value = identity.locator('code');
          await value.waitFor();
          assert.equal(await value.textContent(), syntheticKey);
          assert.equal(
            await identity.locator('.panel-identity-label').textContent(),
            syntheticName,
          );
          const display = await value.evaluate((field) => {
            const card = field.closest('.panel-identity');
            const label = card.querySelector('.panel-identity-label');
            const icon = card.querySelector('.panel-identity-icon svg');
            const status = card.querySelector('.panel-badge');
            const input = card.parentElement.querySelector('form input').getBoundingClientRect();
            const button = card.parentElement.querySelector('form button').getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(field);
            const lines = new Set([...range.getClientRects()].map((rect) => rect.top)).size;
            const overflow = field.scrollWidth - field.clientWidth;
            const valueBox = field.getBoundingClientRect();
            const labelBox = label.getBoundingClientRect();
            const statusBox = status.getBoundingClientRect();
            const cardBox = card.getBoundingClientRect();
            field.scrollLeft = field.scrollWidth;
            const reachesEnd = Math.abs(field.scrollLeft - overflow) <= 1;
            field.scrollLeft = 0;
            return {
              lines,
              overflow,
              reachesEnd,
              focusable: field.tabIndex === 0,
              icon: Boolean(icon),
              stacked:
                labelBox.bottom <= valueBox.top && Math.abs(labelBox.left - valueBox.left) <= 1,
              centeredStatus:
                Math.abs((statusBox.top + statusBox.bottom - cardBox.top - cardBox.bottom) / 2) <=
                  1 &&
                statusBox.left >= valueBox.right - 1 &&
                statusBox.right <= cardBox.right,
              hierarchy: getComputedStyle(label).color !== getComputedStyle(field).color,
              formAligned:
                Math.abs(input.top - button.top) <= 1 &&
                Math.abs(input.height - button.height) <= 1,
            };
          });
          assert.ok(
            display.icon &&
              display.stacked &&
              display.centeredStatus &&
              display.hierarchy &&
              display.formAligned,
            JSON.stringify(display),
          );
          assert.equal(display.lines, 1, `${language} key value stays on one line`);
          assert.ok(
            display.overflow > 0 && display.reachesEnd && display.focusable,
            `${language} long key value remains readable by scrolling: ${JSON.stringify(display)}`,
          );
        }
        if (name === 'status') {
          const running = page.locator('[data-status-row="capture-status"].is-busy');
          await running.waitFor();
          assert.equal(await page.locator('.system-summary details').count(), 0);
          const summary = page.locator('.system-summary');
          assert.deepEqual(await typography(summary.locator('.panel-row-label')), [
            '12px',
            '18px',
            '500',
          ]);
          assert.deepEqual(await typography(summary.locator('.system-group > h3')), [
            '11px',
            '16px',
            '550',
          ]);
          assert.equal(
            await summary
              .locator('[data-status-row="recording"] .panel-status-row')
              .evaluate((node) => node.getBoundingClientRect().height),
            30,
          );
          const separators = await summary
            .locator(':scope > .system-group')
            .evaluateAll((groups) => groups.map((group) => getComputedStyle(group).borderTopWidth));
          assert.deepEqual(separators, ['0px', '0px', '0px', '0px']);
          sectionDividers.push(...(await dividerAppearance(summary.locator('.system-group > h3'))));
          assert.equal(
            await summary.locator('[data-status-row="account-list"] .system-row-note').innerText(),
            language === 'en' ? 'Profiles pending 4' : '待补资料 4',
          );
          const covers = summary.locator('[data-status-row="cover-sync"]');
          const sync = summary.getByRole('region', {
            name: language === 'en' ? english['数据同步'] : '数据同步',
            exact: true,
          });
          for (const id of ['cover-sync', 'avatar-sync']) {
            const badge = sync.locator(`[data-status-row="${id}"] .panel-badge.is-neutral`);
            assert.equal(
              await badge.textContent({ timeout: 5000 }),
              language === 'en' ? 'Refresh incomplete' : '本轮未完成',
            );
          }
          assert.equal(await sync.locator('.system-retry').count(), 0);
          const note = covers.locator('.system-row-note');
          const fullNote =
            language === 'en'
              ? 'Some downloads failed. Cached images remain available.'
              : '部分图片下载失败，已有图片继续使用。';
          assert.equal(await note.textContent(), fullNote);
          const inline = await note.evaluate((node) => {
            const row = node.parentElement;
            if (!row.matches('.panel-status-row')) return null;
            const note = node.getBoundingClientRect();
            const line = row.getBoundingClientRect();
            const label = row.querySelector('.panel-row-label').getBoundingClientRect();
            const value = row.querySelector('.panel-row-value').getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              rowHeight: line.height,
              betweenLabelAndValue:
                note.width > 0 && note.left >= label.right - 1 && note.right <= value.left + 1,
              centered: Math.abs(note.top + note.bottom - line.top - line.bottom) <= 1,
              whiteSpace: style.whiteSpace,
              overflow: style.textOverflow,
            };
          });
          assert.deepEqual(inline, {
            rowHeight: 30,
            betweenLabelAndValue: true,
            centered: true,
            whiteSpace: 'nowrap',
            overflow: 'ellipsis',
          });
          assert.equal(await note.getAttribute('title'), fullNote);
          const coverTooltip = covers.getByRole('tooltip');
          await covers.locator('.status-help-trigger').click();
          await coverTooltip.waitFor();
          assert.equal(await coverTooltip.locator('small').last().textContent(), fullNote);
          await page.keyboard.press('Escape');
          await coverTooltip.waitFor({ state: 'hidden' });
          if (language === 'zh-CN' && width === 1280) {
            const site = sync.locator('[data-status-row="site-access"]');
            const alert = page.getByRole('img', { name: '绑定站点访问异常', exact: true });
            const refreshStatus = () =>
              page.evaluate(() =>
                window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['system'] })),
              );
            siteFailures = 1;
            await refreshStatus();
            await site
              .locator('.panel-badge.is-neutral')
              .filter({ hasText: '本轮未完成' })
              .waitFor();
            assert.equal(await alert.count(), 0);
            siteFailures = 3;
            await refreshStatus();
            await site.locator('.panel-badge.is-error').filter({ hasText: '异常' }).waitFor();
            assert.match(await site.locator('.system-row-note').textContent(), /绑定站点访问失败/);
            assert.equal(await site.locator('.system-retry').count(), 0);
            await alert.waitFor();
            siteFailures = 0;
            await refreshStatus();
            await site.locator('.panel-badge.is-busy').waitFor();
            await alert.waitFor({ state: 'hidden' });
          }
          assert.equal(
            await summary.locator('.status-help-trigger').count(),
            await summary.locator('.panel-status-row').count(),
            'Every visible status row offers an explanation',
          );
          const help = running.locator('.status-help-trigger');
          const tooltip = summary.locator('[role="tooltip"]:visible');
          await help.hover();
          await tooltip.waitFor();
          const glyph = await help.evaluate((button) => {
            const style = getComputedStyle(button);
            const labelStyle = getComputedStyle(button.parentElement.parentElement);
            return {
              inline: button.getBoundingClientRect().width <= parseFloat(labelStyle.fontSize) + 1,
              textColor: style.color === labelStyle.color,
              background: style.backgroundColor,
              border: style.borderTopWidth,
            };
          });
          assert.deepEqual(glyph, {
            inline: true,
            textColor: true,
            background: 'rgba(0, 0, 0, 0)',
            border: '0px',
          });
          assert.equal(
            await help.getAttribute('aria-describedby'),
            await tooltip.getAttribute('id'),
          );
          assert.match(
            await tooltip.textContent(),
            language === 'en' ? /Sync interval/ : /统一同步间隔/,
          );
          await tooltip.hover();
          await page.keyboard.press('Escape');
          await tooltip.waitFor({ state: 'hidden' });
          await page.locator('.toolbar-popover[data-state="open"]').waitFor();
          await help.focus();
          await tooltip.waitFor();
          await page.keyboard.press('Escape');
          await tooltip.waitFor({ state: 'hidden' });
          await page.locator('.toolbar-popover[data-state="open"]').waitFor();
          const tones = await page
            .locator('.system-summary')
            .evaluate((panel) =>
              ['recording', 'capture-status', 'recording-reconnect', 'deletion'].map(
                (id) =>
                  getComputedStyle(panel.querySelector(`[data-status-row="${id}"] .panel-badge`))
                    .color,
              ),
            );
          assert.equal(new Set(tones).size, tones.length, 'Status tones are visibly distinct');
          const capacity = page.locator(
            '[data-status-row="disk-check"] .panel-badge [role="meter"]',
          );
          assert.equal(await capacity.getAttribute('aria-valuenow'), '30');
          const meterInsets = await capacity.evaluate(controlInsets);
          assert(
            Math.abs(meterInsets.start - meterInsets.end) <= 1,
            'Disk usage label is centered in its meter',
          );
          assert.equal(
            await capacity.textContent(),
            language === 'en' ? 'Free 7.0 GiB' : '剩余 7.0 GiB',
          );
          const bar = await capacity.evaluate((node) => ({
            fill: getComputedStyle(node).backgroundImage,
            track: getComputedStyle(node.parentElement).backgroundColor,
            outline: getComputedStyle(node).outlineStyle,
          }));
          assert.match(
            bar.fill,
            /^linear-gradient\(90deg,.* 30%, (?:transparent|rgba\(0, 0, 0, 0\)) 30%\)$/,
          );
          assert.equal(bar.track, 'rgba(0, 0, 0, 0)');
          assert.equal(bar.outline, 'solid');
          const rows = () =>
            page.locator('.system-row:visible').evaluateAll((nodes) =>
              nodes.map((node) => {
                const bounds = node.getBoundingClientRect();
                const label = node.querySelector('.panel-row-label').getBoundingClientRect();
                const state = node.querySelector('.panel-row-value').getBoundingClientRect();
                return {
                  top: bounds.top,
                  height: bounds.height,
                  overlap: label.right > state.left + 1,
                };
              }),
            );
          const before = await rows();
          tasksRunning = false;
          await page.evaluate(() =>
            window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['system'] })),
          );
          const idle = page.locator('[data-status-row="capture-status"]:not(.is-busy)');
          await idle.waitFor();
          assert(
            before.every((row) => !row.overlap),
            'Active task labels must fit',
          );
          assert.deepEqual(await rows(), before, 'Task rows stay in place as their states change');
          tasksRunning = true;
          await page.evaluate(() =>
            window.dispatchEvent(new CustomEvent('stv-sync', { detail: ['system'] })),
          );
          await running.waitFor();
          const panelInsets = await summary.evaluate((panel) => {
            const body = panel.closest('.panel-content');
            const style = getComputedStyle(body);
            const bodyBounds = body.getBoundingClientRect();
            const firstLabel = panel.querySelector('.panel-row-label').getBoundingClientRect();
            return {
              scrollLeft: body.scrollLeft,
              scrollWidth: body.scrollWidth,
              clientWidth: body.clientWidth,
              leftInset: firstLabel.left - bodyBounds.left,
              paddingLeft: parseFloat(style.paddingLeft),
            };
          });
          assert.equal(panelInsets.scrollLeft, 0, JSON.stringify(panelInsets));
          assert(
            panelInsets.scrollWidth <= panelInsets.clientWidth + 1,
            JSON.stringify(panelInsets),
          );
          assert(panelInsets.leftInset >= panelInsets.paddingLeft - 1, JSON.stringify(panelInsets));
          if (language === 'zh-CN' && width === 1280)
            await page.screenshot({ path: '.local/qa/task-state-stable.png' });
          const lastRowReachable = await page
            .locator('.panel-content:has(.system-summary)')
            .evaluate((body) => {
              const rows = body.querySelectorAll('.panel-status-row');
              const oldScrollTop = body.scrollTop;
              body.scrollTop = body.scrollHeight;
              const last = rows[rows.length - 1].getBoundingClientRect();
              const viewport = body.getBoundingClientRect();
              body.scrollTop = oldScrollTop;
              return last.top >= viewport.top - 1 && last.bottom <= viewport.bottom + 1;
            });
          assert(lastRowReachable, 'Status rows remain reachable in the panel body');
        }
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        const size = await page.locator('.toolbar-popover[data-state="open"]').boundingBox();
        menuWidths[name] = size.width;
        const panelKey = `${width}:${name}`;
        if (language === 'zh-CN') geometry.set(panelKey, size);
        else if (
          ['width', 'height'].some(
            (axis) => Math.abs(size[axis] - geometry.get(panelKey)[axis]) > 1,
          )
        )
          problems.push({
            language,
            width,
            panel: name,
            issues: [
              `language changes panel size: ${JSON.stringify(geometry.get(panelKey))} -> ${JSON.stringify(size)}`,
            ],
          });
        const result = await page
          .locator('.toolbar-popover[data-state="open"]')
          .evaluate((panel) => {
            const issues = [],
              body = panel.querySelector('.panel-content'),
              box = panel.getBoundingClientRect();
            if (
              box.left < -1 ||
              box.right > innerWidth + 1 ||
              box.top < -1 ||
              box.bottom > innerHeight + 1
            )
              issues.push('panel outside viewport');
            if (body.scrollWidth > body.clientWidth + 1)
              issues.push(`panel horizontal overflow ${body.scrollWidth}/${body.clientWidth}`);
            const scrolling = [body, ...panel.querySelectorAll('.routing-list,.event-feed')].filter(
              (node) =>
                ['auto', 'scroll'].includes(getComputedStyle(node).overflowY) &&
                node.scrollHeight > node.clientHeight + 1,
            );
            if (scrolling.length > 1) issues.push('panel has nested vertical scroll regions');
            const bodyStyle = getComputedStyle(body),
              children = [...body.children].filter(
                (node) => getComputedStyle(node).display !== 'none',
              );
            const occupied =
              children.reduce((height, node) => height + node.getBoundingClientRect().height, 0) +
              Math.max(0, children.length - 1) * (parseFloat(bodyStyle.rowGap) || 0) +
              parseFloat(bodyStyle.paddingTop) +
              parseFloat(bodyStyle.paddingBottom);
            if (body.scrollHeight <= body.clientHeight + 1 && body.clientHeight > occupied + 2)
              issues.push(`panel reserves unused vertical space ${body.clientHeight}/${occupied}`);
            for (const node of panel.querySelectorAll(
              '.routing-toolbar button, .panel-inline-form button, .panel-content label > span, .panel-section h3, .language-toggle > span, .panel-row-label, .panel-row-value > span:not(.operation-spinner), .panel-badge, .panel-identity-content > strong:not(:has(> code))',
            )) {
              const style = getComputedStyle(node),
                bounds = node.getBoundingClientRect();
              if (!bounds.width || style.textOverflow === 'ellipsis') continue;
              const clipped = node.querySelector('.overflow-text');
              if (clipped) {
                const clip = clipped.getBoundingClientRect();
                if (clip.left < bounds.left - 1 || clip.right > bounds.right + 1)
                  issues.push(`overflow text container escapes: ${node.textContent.trim()}`);
                continue;
              }
              // Check actual text, not rotating progress SVGs whose visual bounds
              // deliberately extend beyond their unrotated inline box.
              const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
              const rects = [];
              while (walker.nextNode()) {
                if (!walker.currentNode.textContent.trim()) continue;
                const range = document.createRange();
                range.selectNodeContents(walker.currentNode);
                rects.push(...range.getClientRects());
              }
              if (
                rects.some((rect) => rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
              )
                issues.push(`text escapes: ${node.textContent.trim()}`);
            }
            const toolbar = panel.querySelector('.routing-toolbar');
            if (toolbar) {
              const controls = [...toolbar.children].map((node) => node.getBoundingClientRect());
              for (let i = 0; i < controls.length; i++)
                for (let j = i + 1; j < controls.length; j++) {
                  const a = controls[i],
                    b = controls[j];
                  if (
                    Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 &&
                    Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1
                  )
                    issues.push('routing controls overlap');
                }
              for (const button of toolbar.querySelectorAll('button')) {
                const range = document.createRange();
                range.selectNodeContents(button);
                if (
                  new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1
                )
                  issues.push(`button label split across lines: ${button.textContent.trim()}`);
              }
            }
            return issues;
          });
        checks.push({ language, width, panel: name, size });
        const scrollPosition = await page
          .locator('.toolbar-popover[data-state="open"] .panel-content')
          .evaluate((body) => {
            body.scrollTop = Math.min(50, body.scrollHeight - body.clientHeight);
            body.dispatchEvent(new Event('scroll', { bubbles: true }));
            return body.scrollTop;
          });
        if (scrollPosition > 0) {
          await page.evaluate(
            () =>
              new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          );
          assert(
            Math.abs(
              (await page
                .locator('.toolbar-popover[data-state="open"] .panel-content')
                .evaluate((body) => body.scrollTop)) - scrollPosition,
            ) <= 1,
            'Panel scrolling must not reset list measurement or scroll position',
          );
        }
        if (result.length) {
          problems.push({ language, width, panel: name, issues: result });
          await page.screenshot({
            path: `.local/qa/localization-${language}-${width}-${name}.png`,
          });
        }
        if (language === 'en' && width === 768 && ['settings', 'keys', 'status'].includes(name))
          await page.screenshot({ path: `.local/qa/localization-verified-${name}.png` });
        await page.keyboard.press('Escape');
        await page.locator('.toolbar-popover').waitFor({ state: 'detached' });
      }
      assert(
        ['settings', 'status', 'history', 'cdn', 'keys'].every(
          (name) => menuWidths[name] < menuWidths.account,
        ),
        `Panels size to their contents at ${width}px in ${language}: ${JSON.stringify(menuWidths)}`,
      );
      const noticeIssue = await page.evaluate(
        (copy) => {
          const picture = document.createElement('div');
          picture.className = 'player-picture';
          picture.style.cssText =
            'position:fixed;inset:0 auto auto 0;width:300px;height:169px;z-index:100000';
          const notice = document.createElement('div');
          notice.className = 'playback-status playback-status--compact';
          const content = document.createElement('div');
          content.className = 'playback-status-content';
          for (const [tag, text] of [
            ['span', '!'],
            ['strong', copy.title],
            ['p', copy.detail],
            ['button', copy.retry],
          ]) {
            const node = document.createElement(tag);
            node.textContent = text;
            if (tag === 'span') node.className = 'playback-status-symbol';
            content.append(node);
          }
          notice.append(content);
          picture.append(notice);
          document.body.append(picture);
          const box = picture.getBoundingClientRect(),
            noticeBox = notice.getBoundingClientRect();
          const outOfBounds =
            notice.scrollWidth > notice.clientWidth + 1 ||
            noticeBox.top < box.top - 1 ||
            noticeBox.bottom > box.bottom + 1;
          notice.classList.remove('playback-status--compact');
          content.querySelector('p').textContent = copy.retry;
          const glyph = content.firstElementChild.getBoundingClientRect();
          const title = content.querySelector('strong').getBoundingClientRect();
          const group = content.getBoundingClientRect();
          const aligned =
            title.left - glyph.right >= 0 &&
            title.left - glyph.right <= 10 &&
            Math.abs(group.left - box.left - (box.right - group.right)) <= 1;
          picture.remove();
          return outOfBounds || !aligned;
        },
        Object.fromEntries(
          Object.entries({
            title: '无法确认公开直播状态',
            detail: '状态接口未返回有效公开状态，为避免继续获取非公开画面，连接已停止。',
            retry: '重新连接',
          }).map(([key, value]) => [key, language === 'en' ? english[value] : value]),
        ),
      );
      if (noticeIssue)
        problems.push({
          language,
          width,
          panel: 'player-notice',
          issues: ['playback notice exceeds the picture or separates its icon from the title'],
        });
    }
    await page.setViewportSize({ width: 1920, height: 900 });
    assert.match(
      (await page.locator('.record-button').first().textContent()).trim(),
      /^\d+$/,
      'Row recording controls use the language-independent row number',
    );
    assert(await page.locator('.record-button').first().getAttribute('aria-description'));
    await page.getByRole('button', { name: '00 演示直播', exact: true }).click();
    await page.locator('.snapshot-cell').first().waitFor();
    await page
      .locator('.snapshot-section')
      .dispatchEvent('pointermove', { clientX: 110, clientY: 110 });
    for (const mode of ['normal', 'fullscreen']) {
      if (mode === 'fullscreen') {
        await page
          .locator('.player-picture')
          .dispatchEvent('pointermove', { clientX: 110, clientY: 110 });
        await page
          .getByRole('button', {
            name: language === 'en' ? english['全屏播放'] : '全屏播放',
            exact: true,
          })
          .click();
        await page.waitForFunction(() => !!document.fullscreenElement);
        await page.locator('.inline-player:fullscreen .media-review').waitFor();
      }
      await page.waitForTimeout(400);
      assert.equal(
        await page.locator('.snapshot-pages').isVisible(),
        true,
        `${mode}: toolbar must remain visible`,
      );
      const separation = await page.evaluate(() => {
        const tools = document.querySelector('.snapshot-pages').getBoundingClientRect();
        const grid = document.querySelector('.snapshot-grid').getBoundingClientRect();
        const picture = document.querySelector('.player-picture').getBoundingClientRect();
        return {
          tools: { x: tools.x, y: tools.y, width: tools.width, height: tools.height },
          parent: document.querySelector('.snapshot-pages').parentElement.className,
          inFullscreen: document.fullscreenElement?.contains(
            document.querySelector('.snapshot-pages'),
          ),
          outsideGrid: tools.bottom <= grid.top + 1,
          outsidePicture: tools.top >= picture.bottom,
          direction: getComputedStyle(document.querySelector('.snapshot-pages')).flexDirection,
        };
      });
      console.log('[qa] Screenshot tools', JSON.stringify({ mode, separation }));
      assert(
        separation.outsideGrid &&
          (mode === 'fullscreen' || separation.outsidePicture) &&
          separation.direction === 'row',
        JSON.stringify({ mode, separation }),
      );
      const imageBounds = await page.locator('.snapshot-cell').evaluateAll((cells) =>
        cells.map((cell) => {
          const box = cell.getBoundingClientRect();
          const image = cell.querySelector('img')?.getBoundingClientRect();
          return {
            width: box.width,
            height: box.height,
            imageWidth: image?.width,
            imageHeight: image?.height,
          };
        }),
      );
      assert(
        imageBounds.every((box) => !box.imageWidth || box.imageWidth <= box.width + 2),
        JSON.stringify({ mode, imageBounds }),
      );
      if (language === 'zh-CN')
        await page.screenshot({ path: `.local/qa/snapshot-tools-${mode}.png` });
      const layout = await page.locator('.snapshot-pages').evaluate((nav) => {
        const bounds = nav.getBoundingClientRect();
        const section = nav.closest('.snapshot-section').getBoundingClientRect();
        const buttons = [...nav.querySelectorAll('button')].filter((button) =>
          button.checkVisibility({ visibilityProperty: true }),
        );
        return {
          height: bounds.height,
          centered: Math.abs(bounds.left + bounds.right - section.left - section.right) <= 2,
          fits: bounds.left >= section.left - 1 && bounds.right <= section.right + 1,
          hitTargets: buttons
            .filter((button) => !button.disabled)
            .every((button) => {
              const rect = button.getBoundingClientRect();
              return button.contains(
                document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
              );
            }),
        };
      });
      assert(
        layout.centered && layout.fits && layout.hitTargets,
        JSON.stringify({ language, mode, layout }),
      );
      const key = `actions:${mode}`;
      if (language === 'zh-CN') geometry.set(key, layout.height);
      else assert.equal(layout.height, geometry.get(key), `${mode}: bilingual toolbar height`);
      const clipping = await page.locator('.snapshot-actions button > span').evaluateAll((labels) =>
        labels.flatMap((node) => {
          if (!node.getBoundingClientRect().width) return [];
          const box = node.closest('button').getBoundingClientRect(),
            range = document.createRange();
          range.selectNodeContents(node);
          return [...range.getClientRects()].some(
            (rect) => rect.left < box.left || rect.right > box.right,
          )
            ? [node.textContent]
            : [];
        }),
      );
      assert.deepEqual(clipping, [], 'Range action labels must fit their controls');
      const stacked = await page
        .locator('.snapshot-pages button:has(span)')
        .evaluateAll((buttons) =>
          buttons.flatMap((button) => {
            const icon = button.querySelector('.ui-icon').getBoundingClientRect();
            const label = button.querySelector('span').getBoundingClientRect();
            return Math.abs(icon.y + icon.height / 2 - label.y - label.height / 2) > 1 ||
              icon.right > label.left
              ? [button.textContent]
              : [];
          }),
        );
      assert.deepEqual(stacked, [], 'Icons and labels share one horizontal row');
    }
    await holdPlayerControls(page);
    await page
      .getByRole('button', {
        name: language === 'en' ? english['退出全屏'] : '退出全屏',
        exact: true,
      })
      .click();
    await page.waitForFunction(() => document.fullscreenElement === null);
    await page.locator('.connection-close').click();
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('.header-tool').first().locator('.tool-trigger').click();
  await page.locator('.toolbar-popover[data-state="open"]').waitFor();
  await page
    .locator('.toolbar-popover[data-state="open"]')
    .evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
  const liveGeometry = () =>
    page.evaluate(() =>
      [
        '.header-tools',
        '.subject-filters',
        '.record-button',
        '.toolbar-popover[data-state="open"]',
      ].map((selector) => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }),
    );
  const beforeSwitch = await liveGeometry();
  await page.locator('.language-toggle').click();
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
  const afterSwitch = await liveGeometry();
  for (const index of [0, 1]) {
    for (const axis of ['x', 'y', 'height'])
      assert.equal(afterSwitch[index][axis], beforeSwitch[index][axis]);
  }
  assert.deepEqual(
    afterSwitch[2],
    beforeSwitch[2],
    'Language switching keeps the directory aligned',
  );
  assert.equal(
    afterSwitch[3].width,
    beforeSwitch[3].width,
    'Panel widths remain stable across languages',
  );
  assert(
    Math.abs(afterSwitch[3].x - beforeSwitch[3].x) < 1,
    'Panel horizontal anchor remains stable',
  );
  assert(
    Math.abs(afterSwitch[3].y - beforeSwitch[3].y) < 1 ||
      Math.abs(
        afterSwitch[3].y + afterSwitch[3].height - beforeSwitch[3].y - beforeSwitch[3].height,
      ) < 1,
    'Natural-height panels retain their anchored edge',
  );
  await writeFile(
    '.local/qa/localization-layout.json',
    JSON.stringify({ checks, problems }, null, 2),
  );
  console.log(JSON.stringify(problems));
  assert.equal(
    problems.length,
    0,
    'Localized panels must wrap text without clipping or horizontal overflow',
  );
} finally {
  await browser?.close();
  await fixture.close();
}
