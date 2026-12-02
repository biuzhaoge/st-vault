import type { LivePlaybackResponse } from '@st-vault/api-schema';
import { ApiError, request } from '../../shared/lib/api';
import { newCommandId } from '../../shared/lib/command-id';

// Three slow opens leave HTTP/1 connections available for the existing players,
// the page's event stream and user commands. Playing videos use no startup permit.
const maxOpening = 3;
let opening = 0;
const waiting = new Set<() => void>();

function enter(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (opening < maxOpening) {
    opening++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const grant = (): void => {
      waiting.delete(grant);
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = (): void => {
      waiting.delete(grant);
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
    };
    waiting.add(grant);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function openLiveStream(
  path: string,
  signal: AbortSignal,
  previous?: string,
  onStart?: () => void,
): Promise<LivePlaybackResponse> {
  await enter(signal);
  let id: string | undefined;
  try {
    try {
      signal.throwIfAborted();
      onStart?.();
      id = newCommandId();
      return await request<LivePlaybackResponse>(path, {
        method: 'POST',
        operation: 'session',
        signal,
        headers: {
          'x-stv-live-id': id,
          ...(previous === undefined ? {} : { 'x-stv-replace-live': previous }),
        },
      });
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else opening--;
    }
  } catch (error) {
    // If the response was lost, dispose of that exact lease without holding a startup permit.
    if (id && !(error instanceof ApiError))
      await releaseLive(id, signal.aborted).catch((failure: unknown) =>
        console.warn('Abandoned live session release failed', failure),
      );
    throw error;
  }
}

interface Closing {
  id: string;
  keepalive: boolean;
  resolve: () => void;
  reject: (cause: unknown) => void;
}
const closing: Closing[] = [];

async function sendClosures(entries: Closing[]): Promise<void> {
  while (entries.length) {
    const batch = entries.splice(0, 64);
    const keepalive = batch.some((entry) => entry.keepalive);
    try {
      if (batch.length === 1)
        await request<void>(`/api/live/${encodeURIComponent(batch[0].id)}`, {
          method: 'DELETE',
          operation: 'session',
          keepalive,
        });
      else
        await request<void>('/api/live/close', {
          method: 'POST',
          operation: 'session',
          keepalive,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionIds: batch.map((entry) => entry.id) }),
        });
    } catch (cause) {
      if (!(batch.length === 1 && cause instanceof ApiError && cause.status === 404)) {
        batch.forEach((entry) => entry.reject(cause));
        continue;
      }
    }
    batch.forEach((entry) => entry.resolve());
  }
}

export function releaseLive(id: string, keepalive = false): Promise<void> {
  return new Promise((resolve, reject) => {
    closing.push({ id, keepalive, resolve, reject });
    // All players leaving the same render turn share a close request.
    if (closing.length === 1) queueMicrotask(() => void sendClosures(closing.splice(0)));
  });
}
