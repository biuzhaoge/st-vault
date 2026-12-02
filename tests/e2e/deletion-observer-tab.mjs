import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { activeRequest } from './support/active-client.mjs';
import { chromium } from 'playwright-core';
import { startFixture } from './support/fixture.mjs';
import { dragRecordedTimeline, showRecordedTimeline } from './support/recorded-timeline.mjs';

const resumeWorker = Promise.withResolvers();
let workerPaused = false;
const fixture = await startFixture({
  archiveBeforeMidnight: true,
  beforeDeletionPrepare: () => {
    workerPaused = true;
    return resumeWorker.promise;
  },
});
let browser;
try {
  const { subjectId, archiveStart, archiveEnd, port } = fixture.info;
  const firstUnitStart = archiveStart - 35 * 60000;
  await fixture.appendSnapshotUnit(firstUnitStart);
  const origin = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({
    executablePath: process.env.STV_QA_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const observer = await context.newPage();
  const errors = [];
  observer.on('pageerror', (error) => errors.push(error.message));
  await observer.goto(origin);
  await observer.getByLabel('6 位 PIN', { exact: true }).fill('012345');
  const subjectRow = '.track-row[data-subject-id="' + subjectId + '"]';
  await observer.locator(subjectRow).waitFor();
  const saved = await activeRequest(observer, 'PUT', '/api/settings', { data: { pollMs: 300000 } });
  assert.equal(saved.status(), 200);
  const lane = await showRecordedTimeline(observer, observer.locator(subjectRow), {
    archiveStart: firstUnitStart,
    archiveEnd,
  });
  await dragRecordedTimeline(observer, lane);
  await observer.waitForFunction(
    () =>
      document.querySelectorAll('.snapshot-cell button[data-favorite-ready="true"]').length >= 2,
  );
  const protectedId = await observer.locator('.snapshot-cell').first().getAttribute('data-key');
  assert(protectedId);
  const video = observer.locator('.studio-viewer .player-stage video');
  await video.evaluate((node) => node.pause());
  const neighbor = observer
    .locator(
      `.track-row:not([data-subject-id="${subjectId}"]) .status-cell-public + .track-lane[data-track-state="ready"]`,
    )
    .first();
  await neighbor.waitFor();
  const unrelatedId = await neighbor.evaluate(
    (node) => node.closest('.track-row').dataset.subjectId,
  );
  const unrelatedRow = `.track-row[data-subject-id="${unrelatedId}"]`;
  await observer.evaluate(
    ({ subjectId, unrelatedRow }) => {
      const lane = document.querySelector(unrelatedRow + ' .track-lane');
      const observation = (window.remoteEdits = {
        favorite: null,
        deletion: null,
        lostReady: false,
      });
      window.addEventListener('stv-sync', (event) => {
        const change = event.detail;
        if (!change.timelineSubjectIds?.includes(subjectId)) return;
        if (!observation.favorite && change.topics?.includes('personal'))
          observation.favorite = { change, at: performance.now() };
        if (
          !observation.deletion &&
          change.topics?.includes('timeline') &&
          change.topics.includes('system') &&
          change.timelineWindow
        )
          observation.deletion = { change, at: performance.now() };
      });
      new MutationObserver((entries) => {
        if (
          observation.favorite &&
          entries.some(
            (entry) => entry.oldValue === 'true' || lane.getAttribute('aria-busy') === 'true',
          )
        )
          observation.lostReady = true;
      }).observe(lane, {
        attributes: true,
        attributeFilter: ['aria-busy'],
        attributeOldValue: true,
      });
      performance.setResourceTimingBufferSize(2000);
    },
    { subjectId, unrelatedRow },
  );

  const observedReads = (operation) =>
    observer.evaluate((name) => {
      const { at, change } = window.remoteEdits[name];
      const urls = performance
        .getEntriesByType('resource')
        .filter((entry) => entry.startTime >= at)
        .map((entry) => new URL(entry.name));
      const ids = urls
        .filter((url) => url.pathname === '/api/workbench' && url.searchParams.has('overview'))
        .flatMap((url) => url.searchParams.get('ids').split(','));
      return {
        change,
        observedAfterMs: Math.round(performance.now() - at),
        ids: [...new Set(ids)],
        pages: urls.filter((url) => url.pathname.endsWith('/snapshot-pages')).length,
        lostReady: window.remoteEdits.lostReady,
      };
    }, operation);
  // Issue writes outside the UI, so the observer can learn of them only through SSE.
  const base = '/api/subjects/' + encodeURIComponent(subjectId);
  const facts = await activeRequest(observer, 'POST', base + '/unit-favorites/query', {
    data: { unitIds: [protectedId] },
  });
  assert.equal(facts.status(), 200);
  const { revision } = await facts.json();
  const savedFavorite = await activeRequest(observer, 'POST', base + '/unit-favorites', {
    data: { unitIds: [protectedId], liked: true, revision },
  });
  assert.equal(savedFavorite.status(), 200);
  await observer.waitForFunction(
    ({ subjectRow, protectedId }) =>
      window.remoteEdits.favorite &&
      document.querySelector(subjectRow + ' .track-clip[data-favorite="true"]') &&
      document.querySelector(`.snapshot-cell[data-key="${protectedId}"] button[data-liked="true"]`),
    { subjectRow, protectedId },
    { timeout: 7000 },
  );
  const favoriteReads = await observedReads('favorite');
  assert.deepEqual(favoriteReads.change.topics, ['personal']);
  assert.deepEqual(favoriteReads.change.timelineSubjectIds, [subjectId]);
  assert.deepEqual(
    favoriteReads.ids,
    [subjectId],
    'Favorite refreshes only the affected directory row',
  );
  assert.equal(
    favoriteReads.pages,
    0,
    'Favorite metadata changes without rereading the media page',
  );

  const response = await activeRequest(observer, 'POST', base + '/deletion-intents', {
    data: {
      commandId: randomUUID(),
      target: { kind: 'range', mode: 'unliked', fromMs: firstUnitStart, toMs: archiveEnd },
    },
  });
  assert.equal(response.status(), 202);
  const job = await response.json();
  await observer.waitForFunction(
    ({ subjectRow, protectedId }) => {
      const row = document.querySelector(subjectRow);
      const clips = row?.querySelectorAll('.track-clip');
      const cards = document.querySelectorAll('.snapshot-cell');
      return (
        window.remoteEdits.deletion &&
        clips?.length === 1 &&
        clips[0].dataset.favorite === 'true' &&
        parseFloat(clips[0].style.width) < 0.5 &&
        cards.length === 1 &&
        cards[0].dataset.key === protectedId
      );
    },
    { subjectRow, protectedId },
    { timeout: 7000 },
  );
  const observation = await observedReads('deletion');
  assert.deepEqual(observation.change.timelineSubjectIds, [subjectId]);
  assert.deepEqual(observation.change.timelineWindow, { fromMs: job.fromMs, toMs: job.toMs });
  assert.deepEqual(
    observation.ids,
    [subjectId],
    'Deletion refreshes only the affected directory row',
  );
  assert.equal(observation.lostReady, false);
  assert.equal(workerPaused, true);
  await observer.locator(unrelatedRow + ' .subject-preview').click();
  await observer.locator(unrelatedRow + '.selected').waitFor();
  await observer.waitForFunction(() => {
    const video = document.querySelector('.studio-viewer .player-stage video');
    return video && !video.paused && video.readyState >= 2;
  });
  assert.deepEqual(errors, []);
  console.log(
    '[qa] The active tab received favorite and deletion changes through scoped notifications and played an unaffected row while the worker was paused.',
    {
      favoriteObservedMs: favoriteReads.observedAfterMs,
      deletionObservedMs: observation.observedAfterMs,
    },
  );
} finally {
  resumeWorker.resolve();
  await browser?.close();
  await fixture.close();
}
