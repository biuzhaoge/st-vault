import { ApiError, request } from '../../shared/lib/api';
import { newCommandId } from '../../shared/lib/command-id';

// A full server holds just the head request from this page. The remaining viewers
// must leave HTTP/1.1 connections available for media, logout and releasing a slot.
const waiting = new Set<() => void>();
let requesting = false;

function enter(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!requesting) {
    requesting = true;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      waiting.delete(grant);
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
    };
    const grant = (): void => {
      waiting.delete(grant);
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    waiting.add(grant);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function reserveLive(
  path: string,
  signal: AbortSignal,
  previous?: string,
): Promise<string> {
  signal.throwIfAborted();
  if (requesting && previous) {
    // The head of this page's queue may itself need the slot being replaced.
    await releaseLive(previous);
    previous = undefined;
  }
  await enter(signal);
  const requestedId = newCommandId();
  try {
    const { sessionId } = await request<{ sessionId: string }>(path, {
      method: 'POST',
      operation: 'reservation',
      signal,
      headers: {
        'x-stv-live-reservation': requestedId,
        ...(previous === undefined ? {} : { 'x-stv-replace-live': previous }),
      },
    });
    return sessionId;
  } catch (error) {
    // The server can grant the lease just as fetch discards its response on abort.
    await releaseLive(requestedId, signal.aborted).catch((failure: unknown) =>
      console.warn('Live reservation cancellation failed', failure),
    );
    throw error;
  } finally {
    const next = waiting.values().next().value;
    if (next) next();
    else requesting = false;
  }
}

export async function releaseLive(id: string, keepalive = false): Promise<void> {
  try {
    await request<void>(`/api/live/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      operation: 'session',
      keepalive,
    });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}
