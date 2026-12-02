import { newCommandId } from './command-id';

export const SESSION_ENDED = 'stv-session-ended';
export const SESSION_VERIFY = 'stv-session-verify';
export type SessionEndReason = 'replaced' | 'expired';

let current: { id: string; fresh: boolean } | undefined;
let lifetime = new AbortController();
let memoryState: Record<string, unknown> = {};
let historyAvailable = true;

function historyState(): Record<string, unknown> {
  if (historyAvailable && typeof window !== 'undefined') {
    const state: unknown = window.history?.state;
    if (state && typeof state === 'object') return { ...state };
  }
  return memoryState;
}

function updateHistory(change: Record<string, unknown>): void {
  memoryState = { ...historyState(), ...change };
  if (historyAvailable && typeof window !== 'undefined') {
    try {
      window.history?.replaceState(memoryState, '');
    } catch {
      // Sandboxed or inactive documents can reject history writes. Keep this document usable.
      historyAvailable = false;
    }
  }
}

function identity(): NonNullable<typeof current> {
  if (current) return current;
  const state = historyState();
  const previous = state.stvClient;
  const navigation =
    typeof window !== 'undefined'
      ? (window.performance?.getEntriesByType?.('navigation')[0] as
          PerformanceNavigationTiming | undefined)
      : undefined;
  // Chromium reports both a duplicate and a history return as back_forward. A duplicate
  // copies the active entry; only an entry that actually left has a departure marker.
  const resume =
    navigation?.type === 'reload' ||
    (navigation?.type === 'back_forward' && state.stvDeparted === true);
  if (
    resume &&
    typeof previous === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(previous)
  ) {
    current = { id: previous, fresh: false };
    updateHistory({ stvDeparted: false });
  } else {
    current = { id: newCommandId(), fresh: true };
    updateHistory({
      stvClient: current.id,
      stvDeparted: false,
      stvSessionEnded: false,
      stvLogoutPending: false,
      stvEntered: false,
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener?.('pagehide', () => updateHistory({ stvDeparted: true }));
    window.addEventListener?.('pageshow', (event) => {
      if (event.persisted) updateHistory({ stvDeparted: false });
    });
  }
  return current;
}

export const clientId = (): string => identity().id;
export const claimOnOpen = (): boolean => identity().fresh;
export const clientSignal = (): AbortSignal => lifetime.signal;
export function endReason(): SessionEndReason | null {
  identity();
  const ended = historyState().stvSessionEnded;
  return ended === 'replaced' || ended === 'expired' ? ended : null;
}
export const hadWorkbench = (): boolean => historyState().stvEntered === true;
export function logoutPending(): boolean {
  identity();
  return historyState().stvLogoutPending === true;
}
export const rememberLogout = (pending: boolean): void =>
  updateHistory({ stvLogoutPending: pending });

export function activateClient(): void {
  if (lifetime.signal.aborted) lifetime = new AbortController();
  updateHistory({ stvSessionEnded: false, stvLogoutPending: false, stvEntered: true });
}

export function endClient(reason: SessionEndReason | 'logout'): void {
  if (lifetime.signal.aborted && (reason !== 'replaced' || endReason() === 'replaced')) return;
  lifetime.abort();
  updateHistory({ stvSessionEnded: reason === 'logout' ? null : reason, stvEntered: false });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SESSION_ENDED));
}

export function localApiUrl(path: string): URL | null {
  const origin = typeof window !== 'undefined' ? window.location?.origin : undefined;
  // Relative URLs also work in server-rendered component tests without a Location object.
  const base = origin ?? 'http://localhost';
  try {
    const url = new URL(path, base);
    return url.origin === base && url.pathname.startsWith('/api/') ? url : null;
  } catch {
    return null;
  }
}

/** Native image, HLS, and EventSource requests cannot attach a custom HTTP header. */
export function clientUrl(path: string): string {
  if (typeof window === 'undefined') return path;
  const url = localApiUrl(path);
  if (!url) return path;
  url.searchParams.set('stvClient', clientId());
  return path.startsWith('/') && !path.startsWith('//')
    ? url.pathname + url.search + url.hash
    : url.href;
}
