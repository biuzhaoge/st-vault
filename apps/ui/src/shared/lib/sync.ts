import { useEffect, useRef } from 'react';
import {
  maxTimelineSubjectIds,
  syncTopics,
  type SyncChange,
  type SyncTopic,
} from '@st-vault/api-schema';
import { DisplayClock } from './display-clock';
import { ApiError, ReadRetryError } from './api';
import { clientUrl, endClient, SESSION_VERIFY } from './workspace-client';
type Invalidation = Pick<
  SyncChange,
  'timelineSubjectIds' | 'timelineWindow' | 'timelineRanges' | 'calendarChanged'
>;
interface RefreshOptions {
  onClock?: boolean;
  clockIntervalMs?: number;
  readOnMount?: boolean;
  timelineSubjectId?: string;
  /** Coalesce bursts: merge invalidations instead of reading again inside this window. */
  minimumIntervalMs?: number;
}
export type SyncReadOutcome = { status: 'retry'; notBeforeMs: number } | { status: 'stop' };
export type SyncReadResult = void | SyncReadOutcome;
export function syncReadFailure(error: unknown, signal?: AbortSignal): SyncReadOutcome {
  if (signal?.aborted && !(signal.reason instanceof Error && signal.reason.name === 'TimeoutError'))
    return { status: 'stop' };
  if (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 429].includes(error.status)
  )
    return { status: 'stop' };
  return {
    status: 'retry',
    notBeforeMs:
      error instanceof ApiError || error instanceof ReadRetryError ? error.notBeforeMs : 0,
  };
}
const EVENT = 'stv-sync';
interface LocalSubjectChange extends SyncChange {
  localSubjectId: string;
}
export function notifySubjectChange(
  localSubjectId: string,
  topics: SyncTopic[],
  timelineWindow?: SyncChange['timelineWindow'],
) {
  const detail: LocalSubjectChange = { localSubjectId, topics, timelineWindow };
  window.dispatchEvent(new CustomEvent(EVENT, { detail }));
}
const CLOCK = 'stv-clock';
const DISPLAY_CLOCK = 'stv-display-clock';
let intervalMs = 5000;
let pageClock: DisplayClock | null = null;
let pageStartup: Promise<void> | null = null;
export const getSyncIntervalMs = (): number => intervalMs;
export const getPageTimeMs = (): number => pageClock?.now() ?? Date.now();
function publishClock(atMs: number, compensate = false): void {
  window.dispatchEvent(new CustomEvent(CLOCK, { detail: atMs }));
  if (compensate) window.dispatchEvent(new CustomEvent(EVENT, { detail: syncTopics }));
}
function useClock(
  callback: (nowMs: number) => void,
  enabled: boolean,
  display: boolean,
  minimumMs = 0,
): void {
  const current = useRef(callback);
  current.current = callback;
  useEffect(() => {
    if (!enabled) return;
    let previous = -Infinity;
    const notice = (event: Event): void => {
      const at = (event as CustomEvent<number>).detail;
      if (document.visibilityState !== 'visible' || (at >= previous && at - previous < minimumMs))
        return;
      previous = at;
      current.current(at);
    };
    window.addEventListener(CLOCK, notice);
    if (display) window.addEventListener(DISPLAY_CLOCK, notice);
    return () => {
      window.removeEventListener(CLOCK, notice);
      if (display) window.removeEventListener(DISPLAY_CLOCK, notice);
    };
  }, [enabled, display, minimumMs]);
}
export function useSyncClock(
  callback: (nowMs: number) => void,
  enabled = true,
  minimumMs = 0,
): void {
  useClock(callback, enabled, false, minimumMs);
}
export function useDisplayClock(callback: (nowMs: number) => void, enabled = true): void {
  useClock(callback, enabled, true);
}
export function usePageSync(enabled: boolean, configuredMs = 5000): void {
  useEffect(() => {
    if (enabled) intervalMs = configuredMs;
  }, [enabled, configuredMs]);
  useEffect(() => {
    if (!enabled) return;
    const displayClock = new DisplayClock(Date.now());
    pageClock = displayClock;
    let release!: () => void;
    const startup = new Promise<void>((resolve) => {
      release = resolve;
    });
    pageStartup = startup;
    const completeStartup = (): boolean => {
      if (pageStartup !== startup) return false;
      pageStartup = null;
      window.clearTimeout(startupDeadline);
      release();
      return true;
    };
    // Subscribe before fetching the initial state. A slow or unavailable
    // stream must not hold the workbench behind its first archive read.
    const startupDeadline = window.setTimeout(completeStartup, 250);
    const display = (): void => {
      const at = displayClock.sample();
      if (at !== null) window.dispatchEvent(new CustomEvent(DISPLAY_CLOCK, { detail: at }));
    };
    let lastClock = Date.now(),
      lastPulse = lastClock;
    let source: EventSource | null = null,
      retry: number | undefined,
      delay = 2000,
      connected = false,
      stopped = false;
    const close = (): void => {
      source?.close();
      source = null;
      connected = false;
      window.clearTimeout(retry);
    };
    const connect = (): void => {
      close();
      if (stopped) return;
      if (typeof EventSource === 'undefined') {
        if (!completeStartup()) publishClock(displayClock.now(), true);
        return;
      }
      const stream = new EventSource(clientUrl('/api/sync'));
      source = stream;
      stream.addEventListener('session-ended', () => {
        if (stopped || source !== stream) return;
        stopped = true;
        close();
        completeStartup();
        endClient('replaced');
      });
      stream.addEventListener('ready', () => {
        if (stopped || source !== stream || document.visibilityState !== 'visible') return;
        connected = true;
        delay = 2000;
        lastClock = Date.now();
        lastPulse = lastClock;
        if (!completeStartup()) publishClock(displayClock.now(), true);
      });
      stream.addEventListener('clock', (event) => {
        if (stopped || source !== stream || document.visibilityState !== 'visible') return;
        try {
          const data = JSON.parse((event as MessageEvent<string>).data) as {
            atMs: number;
            intervalMs: number;
          };
          if (
            !Number.isFinite(data.atMs) ||
            !Number.isFinite(data.intervalMs) ||
            data.intervalMs < 1000 ||
            data.intervalMs > 300000
          )
            return;
          intervalMs = data.intervalMs;
          displayClock.synchronize(data.atMs);
          if (connected) {
            lastClock = Date.now();
            lastPulse = lastClock;
          }
          publishClock(data.atMs);
        } catch (error) {
          console.warn(
            'Invalid synchronization clock',
            error instanceof Error ? error.name : 'unknown',
          );
        }
      });
      stream.addEventListener('change', (event) => {
        if (stopped || source !== stream || document.visibilityState !== 'visible') return;
        try {
          const data = JSON.parse((event as MessageEvent<string>).data) as {
            topics?: unknown;
            timelineSubjectIds?: unknown;
            timelineWindow?: SyncChange['timelineWindow'];
            timelineRanges?: SyncChange['timelineRanges'];
            calendarChanged?: boolean;
          };
          if (!Array.isArray(data.topics)) return;
          const ids = data.timelineSubjectIds;
          const detail: SyncChange = {
            topics: data.topics.filter((topic): topic is SyncTopic =>
              syncTopics.includes(topic as SyncTopic),
            ),
          };
          if (
            Array.isArray(ids) &&
            ids.length > 0 &&
            ids.length <= maxTimelineSubjectIds &&
            ids.every((id: unknown): id is string => typeof id === 'string')
          )
            detail.timelineSubjectIds = ids;
          if (
            detail.timelineSubjectIds &&
            data.timelineWindow &&
            Number.isSafeInteger(data.timelineWindow.fromMs) &&
            Number.isSafeInteger(data.timelineWindow.toMs) &&
            data.timelineWindow.toMs > data.timelineWindow.fromMs
          )
            detail.timelineWindow = data.timelineWindow;
          if (
            Array.isArray(data.timelineRanges) &&
            data.timelineRanges.length <= maxTimelineSubjectIds &&
            data.timelineRanges.every(
              (r: NonNullable<SyncChange['timelineRanges']>[number]) =>
                r &&
                detail.timelineSubjectIds?.includes(r.subjectId) &&
                Number.isSafeInteger(r.fromMs) &&
                Number.isSafeInteger(r.toMs) &&
                r.fromMs < r.toMs,
            )
          )
            detail.timelineRanges = data.timelineRanges;
          if (data.calendarChanged === true) detail.calendarChanged = true;
          window.dispatchEvent(new CustomEvent(EVENT, { detail }));
        } catch (error) {
          console.warn(
            'Invalid synchronization notification',
            error instanceof Error ? error.name : 'unknown',
          );
        }
      });
      stream.onerror = () => {
        if (stopped || source !== stream) return;
        if (stream.readyState === EventSource.CLOSED)
          window.dispatchEvent(new Event(SESSION_VERIFY));
        close();
        completeStartup();
        if (document.visibilityState === 'visible') {
          retry = window.setTimeout(connect, delay);
          delay = Math.min(30000, delay * 2);
        }
      };
    };
    const visibility = (): void => {
      if (stopped) return;
      if (document.visibilityState === 'visible') {
        display();
        connect();
      }
      // Keep the existing stream in hidden tabs for immediate session end. Clock ticks,
      // invalidations and synchronized reads remain foreground-only.
    };
    connect();
    const timer = window.setInterval(() => {
      if (stopped || document.visibilityState !== 'visible') return;
      display();
      const now = Date.now();
      if (
        document.visibilityState === 'visible' &&
        (!connected || now - lastClock > Math.max(15000, 2 * intervalMs)) &&
        now - lastPulse >= intervalMs
      ) {
        lastPulse = now;
        publishClock(displayClock.now(), true);
      }
    }, 250);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stopped = true;
      completeStartup();
      if (pageClock === displayClock) pageClock = null;
      window.clearInterval(timer);
      close();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [enabled]);
}
function mergeInvalidations(pending: Invalidation | undefined, next: Invalidation): Invalidation {
  if (!pending) return next;
  if (!pending.timelineSubjectIds || !next.timelineSubjectIds) return {};
  const ids = [...new Set([...pending.timelineSubjectIds, ...next.timelineSubjectIds])];
  if (ids.length > maxTimelineSubjectIds) return {};
  const a = pending.timelineWindow,
    b = next.timelineWindow;
  return {
    timelineSubjectIds: ids,
    ...(pending.timelineRanges &&
    next.timelineRanges &&
    pending.timelineRanges.length + next.timelineRanges.length <= maxTimelineSubjectIds
      ? { timelineRanges: [...pending.timelineRanges, ...next.timelineRanges] }
      : {}),
    ...(a && b
      ? { timelineWindow: { fromMs: Math.min(a.fromMs, b.fromMs), toMs: Math.max(a.toMs, b.toMs) } }
      : {}),
    ...(pending.calendarChanged || next.calendarChanged ? { calendarChanged: true } : {}),
  };
}

/** Read on opening/resume and shared-clock invalidations; no per-consumer polling timer. */
export function useSyncRefresh(
  topics: SyncTopic[],
  callback: (signal: AbortSignal, invalidation?: Invalidation) => Promise<SyncReadResult>,
  enabled = true,
  scope = '',
  {
    onClock = false,
    clockIntervalMs = 0,
    readOnMount = true,
    timelineSubjectId,
    minimumIntervalMs = 0,
  }: RefreshOptions = {},
): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;
  const key = topics.join('|');
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let activeRead: AbortController | undefined;
    let lastReadAt = -Infinity;
    let running = false,
      queued = false,
      pending: Invalidation | undefined,
      failed: { notBeforeMs: number } | null = null,
      scheduled: number | undefined;
    const run = (): void => {
      if (controller.signal.aborted || pageStartup || document.visibilityState !== 'visible')
        return;
      if (failed && Date.now() < failed.notBeforeMs) return;
      if (running) {
        queued = true;
        return;
      }
      // A read covers invalidations received before it starts. Notifications
      // arriving during it still queue a follow-up, including SSE reconnection.
      window.clearTimeout(scheduled);
      scheduled = undefined;
      lastReadAt = Date.now();
      const invalidation = pending;
      pending = undefined;
      running = true;
      const requestController = new AbortController(),
        cancel = (): void => requestController.abort();
      activeRead = requestController;
      controller.signal.addEventListener('abort', cancel, { once: true });
      const deadline = window.setTimeout(
        () =>
          requestController.abort(
            new DOMException('Synchronization read timed out', 'TimeoutError'),
          ),
        15000,
      );
      const read = async (): Promise<SyncReadResult> =>
        callbackRef.current(requestController.signal, invalidation);
      void read()
        .then((result) => {
          if (controller.signal.aborted) return;
          failed = result && result.status === 'retry' ? result : null;
          if (result && result.status === 'stop') queued = false;
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          const result = syncReadFailure(error, requestController.signal);
          failed = result.status === 'retry' ? result : null;
          if (result.status === 'stop') queued = false;
          if (!requestController.signal.aborted)
            console.warn(
              'Synchronization read failed',
              key,
              error instanceof Error ? error.name : 'unknown',
            );
        })
        .finally(() => {
          window.clearTimeout(deadline);
          controller.signal.removeEventListener('abort', cancel);
          activeRead = undefined;
          running = false;
          if (queued) {
            queued = false;
            schedule();
          }
        });
    };
    const schedule = (invalidation?: Invalidation): void => {
      if (invalidation) pending = mergeInvalidations(pending, invalidation);
      if (failed && Date.now() < failed.notBeforeMs) return;
      if (
        !controller.signal.aborted &&
        document.visibilityState === 'visible' &&
        scheduled === undefined
      )
        scheduled = window.setTimeout(
          () => {
            scheduled = undefined;
            run();
          },
          // A burst merges into one read; the pending invalidations are kept either way.
          Math.max(80, lastReadAt + minimumIntervalMs - Date.now()),
        );
    };
    const visibility = () => {
      if (document.visibilityState === 'visible') return; // The shared SSE reconnect reconciles on resume.
      activeRead?.abort();
      window.clearTimeout(scheduled);
      scheduled = undefined;
      queued = false;
    };
    document.addEventListener('visibilitychange', visibility);
    const subscribed = key.split('|');
    const notice = (event: Event): void => {
      const detail = (event as CustomEvent<SyncTopic[] | SyncChange>).detail;
      if (!detail) return;
      const change: SyncChange = Array.isArray(detail) ? { topics: detail } : detail;
      const match = change.topics.filter((topic) => subscribed.includes(topic));
      if (!match.length) return;
      // Only a standalone personal notification is a scoped favorite commit.
      // A heartbeat can also report a global personal change alongside another row's timeline.
      const personalCommit = change.topics.length === 1 && change.topics[0] === 'personal';
      const ids =
        'localSubjectId' in change && typeof change.localSubjectId === 'string'
          ? [change.localSubjectId]
          : personalCommit ||
              (match.includes('timeline') &&
                match.every((t) => t === 'subjects' || t === 'timeline' || t === 'seen')) ||
              match.every((t) => t === 'seen')
            ? change.timelineSubjectIds
            : undefined;
      if (ids?.length && timelineSubjectId && !ids.includes(timelineSubjectId)) return;
      schedule(
        ids?.length
          ? {
              timelineSubjectIds: ids,
              timelineWindow: change.timelineWindow,
              timelineRanges: change.timelineRanges,
              calendarChanged: change.calendarChanged,
            }
          : {},
      );
    };
    window.addEventListener(EVENT, notice);
    const clock = (): void => {
      if ((onClock && Date.now() - lastReadAt >= clockIntervalMs) || failed) schedule({});
    };
    window.addEventListener(CLOCK, clock);
    // Start foreground scopes at the end of this turn, without the background
    // coalescing delay. Same-turn connection notices are covered by this read.
    if (readOnMount)
      queueMicrotask(() => {
        if (pageStartup) void pageStartup.then(run);
        else run();
      });
    return () => {
      controller.abort();
      window.clearTimeout(scheduled);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener(EVENT, notice);
      window.removeEventListener(CLOCK, clock);
    };
  }, [
    key,
    enabled,
    scope,
    onClock,
    clockIntervalMs,
    readOnMount,
    timelineSubjectId,
    minimumIntervalMs,
  ]);
}
