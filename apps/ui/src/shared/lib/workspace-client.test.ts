import { afterEach, expect, it, vi } from 'vitest';

const previous = 'b312c6a6-7b8a-4b70-a427-f9794dee5b1d';

async function openPage(type: string, inherited: Record<string, unknown>) {
  vi.resetModules();
  const history = {
    state: inherited,
    replaceState(next: Record<string, unknown>) {
      this.state = next;
    },
  };
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      history,
      location: new URL('http://nas.local:3000/'),
      performance: { getEntriesByType: () => [{ type }] },
    }),
  );
  const client = await import('./workspace-client');
  return { client, history };
}
afterEach(() => vi.unstubAllGlobals());

it.each(['navigate', 'back_forward'])(
  'gives new or duplicated %s documents a fresh client',
  async (type) => {
    const { client, history } = await openPage(type, {
      stvClient: previous,
      stvSessionEnded: 'replaced',
      stvLogoutPending: true,
      other: 12,
    });
    expect(client.clientId()).not.toBe(previous);
    expect(client.clientId()).toBe(history.state.stvClient);
    expect(client.claimOnOpen()).toBe(true);
    expect(client.endReason()).toBeNull();
    expect(client.logoutPending()).toBe(false);
    expect(history.state.other).toBe(12);
  },
);

it('resumes only the same entry on reload and keeps a displaced reload locked', async () => {
  const { client } = await openPage('reload', { stvClient: previous, stvSessionEnded: 'replaced' });
  expect(client.clientId()).toBe(previous);
  expect(client.claimOnOpen()).toBe(false);
  expect(client.endReason()).toBe('replaced');
});

it('resumes a real history return without claiming but an active duplicate has no departure marker', async () => {
  const original = await openPage('navigate', {});
  const id = original.client.clientId();
  window.dispatchEvent(new Event('pagehide'));
  const returned = await openPage('back_forward', original.history.state);
  expect(returned.client.clientId()).toBe(id);
  expect(returned.client.claimOnOpen()).toBe(false);
  const duplicate = await openPage('back_forward', returned.history.state);
  expect(duplicate.client.clientId()).not.toBe(id);
  expect(duplicate.client.claimOnOpen()).toBe(true);
});

it('preserves signed query values and appends an id only to first-party API URLs', async () => {
  const { client } = await openPage('reload', { stvClient: previous });
  expect(client.clientUrl('/api/live.m3u8?unit=A%2FB#t')).toBe(
    '/api/live.m3u8?unit=A%2FB&stvClient=' + previous + '#t',
  );
  expect(client.clientUrl('http://nas.local:3000/api/live?stvClient=older')).toBe(
    'http://nas.local:3000/api/live?stvClient=' + previous,
  );
  for (const url of [
    '/assets/logo.png',
    'https://external.test/api/private',
    '//external.test/api/private',
    'blob:http://nas.local:3000/example',
  ])
    expect(client.clientUrl(url)).toBe(url);
});

it('cancels the old owner exactly once and explicit re-entry gets a new cancellation scope', async () => {
  const { client } = await openPage('reload', { stvClient: previous });
  const ended = vi.fn();
  window.addEventListener(client.SESSION_ENDED, ended);
  const old = client.clientSignal();
  client.endClient('replaced');
  client.endClient('expired');
  expect(old.aborted).toBe(true);
  expect(client.endReason()).toBe('replaced');
  expect(ended).toHaveBeenCalledTimes(1);
  client.activateClient();
  expect(client.clientSignal().aborted).toBe(false);
  expect(client.clientSignal()).not.toBe(old);
  expect(client.endReason()).toBeNull();
});
