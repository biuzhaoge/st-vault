import { afterEach, expect, it, vi } from 'vitest';

const pinGate = { authenticated: false, setupRequired: true };
const signedIn = { authenticated: true, setupRequired: false, instanceId: 'nas', userId: 'admin' };
async function entry(type: string, state: Record<string, unknown> = {}) {
  vi.resetModules();
  const history = {
    state,
    replaceState(next: typeof state) {
      this.state = next;
    },
  };
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      history,
      location: new URL('http://nas.local'),
      localStorage: { getItem: () => null },
      performance: { getEntriesByType: () => [{ type }] },
    }),
  );
  return (await import('./session-entry')).readEntrySession;
}
afterEach(() => vi.unstubAllGlobals());
it('claims a newly opened tab a single time even when mounted twice', async () => {
  const read = await entry('navigate');
  const fetcher = vi.fn(() => Promise.resolve(Response.json(signedIn)));
  vi.stubGlobal('fetch', fetcher);
  expect(await Promise.all([read(), read()])).toEqual([signedIn, signedIn]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]).toMatchObject({ 0: '/api/session/claim', 1: { method: 'POST' } });
});
it('falls back to the setup or PIN screen when the new tab has no login', async () => {
  const read = await entry('navigate');
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: 'unauthorized' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(pinGate));
  vi.stubGlobal('fetch', fetcher);
  expect(await read()).toEqual(pinGate);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/session/claim', '/api/session']);
});
it('only reads the existing owner on reload or after an uncertain claim', async () => {
  const read = await entry('reload', { stvClient: '11111111-1111-4111-8111-111111111111' });
  const fetcher = vi
    .fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: 'session_replaced' }, { status: 401 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(read()).rejects.toMatchObject({ status: 401, message: 'session_replaced' });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/session']);
  const fresh = await entry('navigate');
  fetcher
    .mockClear()
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json(signedIn));
  await expect(fresh()).rejects.toThrow();
  expect(await fresh()).toEqual(signedIn);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/session/claim', '/api/session']);
});
