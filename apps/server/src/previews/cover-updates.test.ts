import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Subject } from '@st-vault/api-schema';
import { openArchive } from '../archive/index.js';
import { accountAvatarSource } from '../provider/account-profile.js';
import { createPreviews, type PreviewOptions } from './index.js';

const image = Buffer.from([255, 216, 255, 217]),
  liveImage = Buffer.from([255, 216, 255, 224, 255, 217]);
const id = 'stripchat:42',
  defaultUrl = 'https://static-cdn.strpst.com/previews/42',
  live = (stamp: number) => 'https://img.doppiocdn.org/snapshot/42/' + stamp;
const address = (input: string | URL | Request) =>
  input instanceof Request ? input.url : String(input);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
async function fixture(overrides: Partial<PreviewOptions> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-demanded-covers-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const settings = new Map<string, string>();
  let now = 1000000,
    source = defaultUrl;
  const fetch = vi.fn<typeof globalThis.fetch>((url) =>
    Promise.resolve(new Response(address(url).includes('/snapshot/') ? liveImage : image)),
  );
  const archive = {
    listSubjects: vi.fn(() => Promise.resolve([])),
    getSubject: vi.fn((key: string) =>
      Promise.resolve({ id: key, providerId: Number(key.slice(10)) } as Subject),
    ),
    subjectPreview: vi.fn(() => Promise.resolve(source)),
    getSetting: (key: string) => Promise.resolve(settings.get(key) ?? null),
    setSetting: (key: string, value: string) => {
      settings.set(key, value);
      return Promise.resolve();
    },
    locate: vi.fn(),
    timeline: vi.fn(),
    media: vi.fn(),
    hasMedia: vi.fn(),
  };
  const options = {
    archive,
    fetch,
    cacheRoot: root,
    mediaRoot: root,
    now: () => now,
    ...overrides,
  };
  const previews = createPreviews(options);
  cleanup.push(() => previews.close());
  const status = async () =>
    (await previews.backgroundTasks!()).find((t) => t.id === 'cover-sync')!;
  const settled = () => vi.waitFor(async () => expect((await status()).state).not.toBe('running'));
  return {
    previews,
    archive,
    fetch,
    settings,
    options,
    status,
    settled,
    advance: (ms: number) => {
      now += ms;
    },
    source: (url: string) => {
      source = url;
    },
    calls: () => fetch.mock.calls.map(([url]) => address(url)),
  };
}
it('accepts the actual offline preview host without accepting lookalike origins', () => {
  expect(accountAvatarSource(defaultUrl)).not.toBeNull();
  expect(accountAvatarSource('https://static-cdn.strpst.com.attacker.invalid/a')).toBeNull();
});
it('never lists subjects or schedules image downloads at startup, on observations or on a cached-only request', async () => {
  const f = await fixture();
  for (let i = 1; i <= 100; i++) f.previews.observeCover!('stripchat:' + i, live(i));
  await expect(f.previews.cover(id, undefined, true)).rejects.toHaveProperty(
    'code',
    'preview_not_found',
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(f.archive.listSubjects).not.toHaveBeenCalled();
  expect(f.archive.subjectPreview).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  await f.previews.cover(id);
  expect(f.calls()).toEqual([live(42)]);
});
it('samples the latest observed version only on demand and restores the offline source', async () => {
  const f = await fixture();
  expect([...(await f.previews.cover(id))]).toEqual([...image]);
  f.previews.observeCover!(id, live(1));
  expect([...(await f.previews.cover(id))]).toEqual([...image]);
  await f.settled();
  for (const stamp of [2, 3, 4]) {
    f.advance(5000);
    f.previews.observeCover!(id, live(stamp));
    await f.previews.cover(id);
  }
  expect(f.calls()).toEqual([defaultUrl, live(1)]);
  f.advance(15000);
  expect(f.calls()).toEqual([defaultUrl, live(1)]);
  await Promise.all([f.previews.cover(id), f.previews.cover(id)]);
  await f.settled();
  expect(f.calls()).toEqual([defaultUrl, live(1), live(4)]);
  expect([...(await f.previews.cover(id, undefined, true))]).toEqual([...liveImage]);
  f.previews.observeCover!(id, null);
  await f.previews.cover(id);
  await f.settled();
  expect([...(await f.previews.cover(id, undefined, true))]).toEqual([...image]);
  expect(f.calls()).toHaveLength(3);
});
it('keeps the last good version on failure and retries a failed image only on renewed demand', async () => {
  const f = await fixture();
  await f.previews.cover(id);
  f.previews.observeCover!(id, live(1));
  f.fetch.mockResolvedValue(new Response(null, { status: 503 }));
  await f.previews.cover(id);
  await f.settled();
  expect(await f.status()).toMatchObject({
    failed: 1,
    error: 'cover_refresh_partial',
    consecutiveFailures: 1,
    nextRunAtMs: null,
  });
  const count = f.calls().length;
  f.advance(4999);
  expect([...(await f.previews.cover(id))]).toEqual([...image]);
  expect(f.calls()).toHaveLength(count);
  f.advance(65000);
  await f.previews.retryCovers!();
  expect(f.calls()).toHaveLength(count);
  f.fetch.mockImplementation(() => Promise.resolve(new Response(liveImage)));
  await f.previews.cover(id);
  await f.settled();
  expect(f.calls()).toHaveLength(count + 1);
  expect([...(await f.previews.cover(id, undefined, true))]).toEqual([...liveImage]);
  expect(await f.status()).toMatchObject({ failed: 0, error: null });
});
it('uses a stored list cover when the first live snapshot fails, honoring its separate retry qualification', async () => {
  const f = await fixture();
  f.previews.observeCover!(id, live(1));
  f.fetch.mockImplementation((url) =>
    Promise.resolve(
      address(url) === live(1) ? new Response(null, { status: 503 }) : new Response(image),
    ),
  );
  expect([...(await f.previews.cover(id))]).toEqual([...image]);
  expect(f.calls()).toEqual([live(1), defaultUrl]);
  await f.previews.cover(id);
  expect(f.calls()).toHaveLength(2);
  f.advance(5000);
  await f.previews.cover(id);
  await f.settled();
  expect(f.calls()).toHaveLength(3);
  expect(await f.status()).toMatchObject({ failed: 1, consecutiveFailures: 2 });
});
it('uses a mirror on transport failure and leaves an unchanged source untouched', async () => {
  const f = await fixture();
  f.fetch.mockImplementation((url) =>
    new URL(address(url)).hostname === 'static-cdn.strpst.com'
      ? Promise.reject(Error('connection reset'))
      : Promise.resolve(new Response(image)),
  );
  await f.previews.cover(id);
  expect(f.calls().map((url) => new URL(url).hostname)).toEqual([
    'static-cdn.strpst.com',
    'static-proxy.strpst.com',
  ]);
  f.advance(16000);
  await f.previews.cover(id);
  await f.settled();
  expect(f.calls()).toHaveLength(2);
  f.source(defaultUrl + '-new');
  f.advance(16000);
  await f.previews.cover(id);
  await f.settled();
  expect(f.calls().at(-1)).toContain('42-new');
});
it('keeps a missing source quiet until a real source is observed', async () => {
  const f = await fixture();
  f.source('');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const key of [id, 'stripchat:43']) {
    f.previews.observeCover!(key, null);
    await expect(f.previews.cover(key)).rejects.toHaveProperty('code', 'preview_not_found');
  }
  expect(f.fetch).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
  expect(await f.status()).toMatchObject({ failed: 0, error: null });
  f.previews.observeCover!(id, live(1));
  await f.previews.cover(id);
  expect(f.calls()).toEqual([live(1)]);
});
it('serves a persisted cover after restarting without replacing it unattended', async () => {
  const f = await fixture();
  const root = await mkdtemp(path.join(tmpdir(), 'stv-cover-library-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const archive = await openArchive({ root });
  cleanup.push(() => archive.close());
  await archive.upsertSubjects([
    { id, providerId: 42, handle: 'fixture', previewSourceUrl: defaultUrl },
  ]);
  const options = { ...f.options, archive };
  const original = createPreviews(options);
  try {
    original.observeCover!(id, live(1));
    await original.cover(id);
  } finally {
    await original.close();
  }
  const reopened = createPreviews(options);
  cleanup.push(() => reopened.close());
  expect([...(await reopened.cover(id, undefined, true))]).toEqual([...liveImage]);
  expect(await archive.getSetting('preview.cover-source.42')).toBe(live(1));
  expect(f.calls()).toEqual([live(1)]);
});
it('limits concurrent demanded downloads to one while recording is busy', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture({ networkConcurrency: 4, mediaBusy: () => true });
  let active = 0,
    peak = 0;
  f.fetch.mockImplementation(async () => {
    active++;
    peak = Math.max(peak, active);
    await gate;
    active--;
    return new Response(image);
  });
  const all = Promise.all([42, 43, 44].map((n) => f.previews.cover('stripchat:' + n)));
  try {
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(1));
  } finally {
    release();
    await all;
  }
  expect(peak).toBe(1);
});
it('keeps an in-flight cover for the second tab when the first tab leaves', async () => {
  const f = await fixture(),
    controller = new AbortController();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.fetch.mockImplementation(async () => {
    await gate;
    return new Response(image);
  });
  const first = f.previews.cover(id, controller.signal),
    second = f.previews.cover(id);
  try {
    await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(first).rejects.toHaveProperty('code', 'preview_cancelled');
  } finally {
    finish();
  }
  expect([...(await second)]).toEqual([...image]);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});
it('does not start a cover refresh after the reader leaves during metadata lookup', async () => {
  const f = await fixture({ mediaRoot: undefined, cacheRoot: undefined });
  const controller = new AbortController();
  let release!: (subject: Subject) => void;
  f.archive.getSubject.mockImplementationOnce(
    () =>
      new Promise<Subject>((resolve) => {
        release = resolve;
      }),
  );
  const request = f.previews.cover(id, controller.signal);
  await vi.waitFor(() => expect(f.archive.getSubject).toHaveBeenCalledOnce());
  controller.abort();
  await expect(request).rejects.toHaveProperty('code', 'preview_cancelled');
  release({ id, providerId: 42 } as Subject);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.archive.getSubject).toHaveBeenCalledOnce();
  expect(f.fetch).not.toHaveBeenCalled();
  expect([...(await f.previews.cover(id))]).toEqual([...image]);
});

it('does not cool down or diagnose a cancelled foreground request', async () => {
  const f = await fixture(),
    controller = new AbortController();
  f.fetch.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        ),
      ),
  );
  const first = f.previews.cover(id, controller.signal);
  await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(1));
  controller.abort();
  await expect(first).rejects.toHaveProperty('code', 'preview_cancelled');
  await f.settled();
  await f.previews.cover(id);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(await f.status()).toMatchObject({ failed: 0 });
});
