import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createSubjectAvatars } from './avatars.js';
import type { Subject } from '@st-vault/api-schema';

const urlOf = (url: string | URL | Request) =>
  typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
it.each([
  [false, 4],
  [true, 1],
] as const)(
  'drains all queued portraits with media pressure %s and %i download slots',
  async (busy, slots) => {
    const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-parallel-'));
    const rows = Array.from(
      { length: 17 },
      (_, index) => ({ id: `stripchat:${index + 1}`, providerId: index + 1 }) as Subject,
    );
    const settings = new Map(
      rows.map((row) => [
        `preview.avatar-source.${row.id}`,
        `https://static-cdn.strpst.com/avatars/${row.providerId}`,
      ]),
    );
    let active = 0,
      maximum = 0;
    const fetch = vi.fn(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return new Response(Buffer.from([255, 216, 255, 217]));
    });
    const service = createSubjectAvatars({
      root,
      concurrency: 4,
      mediaBusy: () => busy,
      fetch,
      archive: {
        getSubject: (id) => Promise.resolve(rows.find((row) => row.id === id) ?? null),
        getSetting: (key) => Promise.resolve(settings.get(key) ?? null),
        setSetting: (key, value) => {
          settings.set(key, value);
          return Promise.resolve();
        },
      },
    });
    try {
      await Promise.all(rows.map((row) => service.read(row.id)));
      await service.refresh();
      expect(fetch).toHaveBeenCalledTimes(17);
      expect(maximum).toBe(slots);
      expect(service.status()).toMatchObject({ state: 'idle', pending: 0 });
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
it('only retries a failed portrait on renewed demand or explicit retry', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-recovery-'));
  const image = Buffer.from([255, 216, 255, 217]);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(image));
  const settings = new Map([
    ['preview.avatar-source.stripchat:42', 'https://static-cdn.strpst.com/avatars/first'],
  ]);
  const service = createSubjectAvatars({
    root,
    fetch,
    archive: {
      getSubject: () => Promise.resolve({ id: 'stripchat:42', providerId: 42 } as Subject),
      getSetting: (key) => Promise.resolve(settings.get(key) ?? null),
      setSetting: (key, value) => {
        settings.set(key, value);
        return Promise.resolve();
      },
    },
  });
  try {
    await service.read('stripchat:42');
    expect(service.status()).toMatchObject({
      state: 'retrying',
      failed: 1,
      consecutiveFailures: 1,
    });
    await service.refresh();
    expect(service.status()).toMatchObject({
      state: 'retrying',
      failed: 1,
      consecutiveFailures: 2,
    });
    await service.refresh();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(service.status()).toMatchObject({
      state: 'idle',
      failed: 0,
      error: null,
      consecutiveFailures: 0,
    });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('waits for a stored portrait source before downloading an avatar', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-sites-'));
  const image = Buffer.from([255, 216, 255, 217]);
  const id = 'stripchat:42';
  const source = 'https://static-cdn.strpst.com/avatars/frame';
  const settings = new Map<string, string>();
  const fetch = vi.fn((input: string | URL | Request) => {
    expect(urlOf(input)).toBe(source);
    return Promise.resolve(new Response(image));
  });
  const service = createSubjectAvatars({
    root,
    fetch,
    archive: {
      getSubject: () => Promise.resolve({ id, providerId: 42 } as Subject),
      getSetting: (key) => Promise.resolve(settings.get(key) ?? null),
      setSetting: (key, value) => {
        settings.set(key, value);
        return Promise.resolve();
      },
    },
  });
  try {
    await service.read(id);
    await service.refresh();
    expect(await service.read(id)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    settings.set(`preview.avatar-source.${id}`, source);
    await service.read(id);
    expect(await service.read(id)).toEqual(image);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
it('warms requested avatars, skips unchanged versions across restarts and retains valid bytes on failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-'));
  const settings = new Map([
    ['preview.avatar-source.stripchat:42', 'https://static-cdn.strpst.com/avatars/first'],
  ]);
  const image = Buffer.from([255, 216, 255, 217]);
  const archive = {
    getSubject: () => Promise.resolve({ id: 'stripchat:42', providerId: 42 } as Subject),
    getSetting: (key: string) => Promise.resolve(settings.get(key) ?? null),
    setSetting: (key: string, value: string) => {
      settings.set(key, value);
      return Promise.resolve();
    },
  };
  const fetch = vi.fn(() => Promise.resolve(new Response(image)));
  let service = createSubjectAvatars({ root, archive, fetch });
  try {
    expect(await service.read('stripchat:42')).toEqual(image);
    expect(await service.read('stripchat:42')).toEqual(image);
    await service.refresh();
    expect(fetch).toHaveBeenCalledTimes(1);
    await service.close();
    service = createSubjectAvatars({ root, archive, fetch });
    expect(await service.read('stripchat:42')).toEqual(image);
    await service.refresh();
    expect(fetch).toHaveBeenCalledTimes(1);
    settings.set(
      'preview.avatar-source.stripchat:42',
      'https://static-cdn.strpst.com/avatars/second',
    );
    fetch.mockImplementation(() => Promise.resolve(new Response('unavailable', { status: 503 })));
    await service.read('stripchat:42');
    await service.refresh();
    expect(await service.read('stripchat:42')).toEqual(image);
    expect(settings.get('preview.avatar-version.stripchat:42')).toContain('/first');
    fetch.mockImplementation(() => Promise.resolve(new Response(image)));
    await service.refresh();
    expect(settings.get('preview.avatar-version.stripchat:42')).toContain('/second');
    expect(await service.read('stripchat:42')).toEqual(image);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects an unsafe stored portrait URL without making a network request', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-profile-'));
  const fetch = vi.fn(() => Promise.resolve(new Response('unexpected')));
  const service = createSubjectAvatars({
    root,
    fetch,
    archive: {
      getSubject: () => Promise.resolve({ id: 'stripchat:42', providerId: 42 } as Subject),
      getSetting: () => Promise.resolve('https://attacker.invalid/portrait'),
      setSetting: () => Promise.resolve(),
    },
  });
  try {
    await service.read('stripchat:42');
    await service.refresh();
    expect(await service.read('stripchat:42')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps failed avatar refresh observable through an idle heartbeat without exposing source details', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-observation-'));
  let fail = true;
  const fetch = vi.fn(() =>
    Promise.resolve(
      fail ? new Response(null, { status: 503 }) : new Response(Buffer.from([255, 216, 255, 217])),
    ),
  );
  const service = createSubjectAvatars({
    root,
    fetch,
    archive: {
      getSubject: () => Promise.resolve({ id: 'stripchat:42', providerId: 42 } as Subject),
      getSetting: () => Promise.resolve('https://static-cdn.strpst.com/avatars/private'),
      setSetting: () => Promise.resolve(),
    },
  });
  try {
    expect(service.status()).toMatchObject({ state: 'idle', pending: 0 });
    expect(fetch).not.toHaveBeenCalled();
    await service.read('stripchat:42');
    expect(service.status().pending).toBe(1);
    await service.refresh();
    expect(service.status()).toMatchObject({
      state: 'retrying',
      failed: 1,
      lastSuccessAtMs: null,
      error: 'avatar_refresh_partial',
    });
    await service.refresh();
    expect(service.status().state).toBe('retrying');
    expect(JSON.stringify(service.status())).not.toContain('https:');
    fail = false;
    await service.read('stripchat:42');
    await service.refresh();
    expect(service.status()).toMatchObject({ state: 'idle', failed: 0, error: null });
    expect(service.status().lastSuccessAtMs).toBeGreaterThan(0);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('coalesces first reads and never looks up unrequested subjects', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'stv-avatar-demand-'));
  const id = 'stripchat:123';
  const getSubject = vi.fn((key: string) => Promise.resolve({ id: key } as Subject));
  const getSetting = vi.fn(() => Promise.resolve('https://static-cdn.strpst.com/avatars/only'));
  const image = Buffer.from([255, 216, 255, 217]);
  const fetch = vi.fn(() => Promise.resolve(new Response(image)));
  const service = createSubjectAvatars({
    root,
    fetch,
    archive: { getSubject, getSetting, setSetting: () => Promise.resolve() },
  });
  try {
    await service.refresh();
    expect(getSetting).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await Promise.all([service.read(id), service.read(id)])).toEqual([image, image]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(getSubject.mock.calls.map(([key]) => key)).toEqual([id]);
    expect(service.status().nextRunAtMs).toBeNull();
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
