import type { ServerResponse } from 'node:http';
import type { FavoriteCommit } from '../ports.js';
import { syncTopics, type SyncChange, type SyncTopic } from '@st-vault/api-schema';
import type { SyncClock } from '../runtime/sync-clock.js';

type FingerprintedTopic = Exclude<SyncTopic, 'seen'>;
const fingerprintedTopics = syncTopics.filter((topic) => topic !== 'seen');
export type SyncSnapshot = Record<FingerprintedTopic, string> &
  Pick<SyncChange, 'timelineSubjectIds' | 'timelineWindow' | 'timelineRanges' | 'calendarChanged'>;
interface Client {
  owner: string;
  response: ServerResponse;
  ready: boolean;
  lastWrite: number;
  dispose: () => void;
}
/** One shared local read loop, regardless of the number of visible browser tabs. */
export function createSyncHub(options: {
  clock?: SyncClock;
  read: () => Promise<SyncSnapshot>;
  authorized: (owner: string) => boolean;
  now?: () => number;
  intervalMs?: number;
}) {
  const clients = new Set<Client>(),
    fingerprints = new Map<SyncTopic, string>(),
    sentAt = new Map<SyncTopic, number>();
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | undefined,
    running = false,
    closed = false,
    pending: Promise<void> | undefined;
  let lastRunAtMs: number | null = null,
    lastSuccessAtMs: number | null = null,
    lastFailedPeriod: number | undefined,
    consecutiveFailures = 0;
  const minimum: Record<FingerprintedTopic, number> = {
    subjects: 1000,
    timeline: 5000,
    events: 1000,
    account: 1000,
    keys: 1000,
    system: 15000,
    personal: 1000,
    playback: 1000,
  };
  const closeClient = (client: Client): void => {
    client.dispose();
    client.response.destroy();
  };
  const endSession = (client: Client): void => {
    client.dispose();
    if (!client.response.destroyed && !client.response.writableEnded)
      client.response.end('event: session-ended\ndata: {}\n\n');
  };
  const write = (client: Client, data: string): void => {
    if (client.response.destroyed || client.response.writableEnded) {
      client.dispose();
      return;
    }
    try {
      if (!client.response.write(data)) closeClient(client);
      else client.lastWrite = now();
    } catch {
      closeClient(client);
    }
  };
  const tick = async (): Promise<void> => {
    if (running || closed || !clients.size) return;
    for (const client of clients) if (!options.authorized(client.owner)) endSession(client);
    if (!clients.size) return;
    running = true;
    lastRunAtMs = now();
    const period = options.clock?.periodNumber();
    try {
      if (options.clock)
        for (const client of clients)
          write(
            client,
            `event: clock\ndata: ${JSON.stringify({ atMs: now(), intervalMs: options.clock.intervalMs() })}\n\n`,
          );
      const personalAtRead = fingerprints.get('personal');
      const values = await options.read(),
        topics: SyncTopic[] = [];
      if (closed) return;
      for (const topic of fingerprintedTopics) {
        const known = fingerprints.get(topic);
        // A favorite can commit while this older snapshot is being read.
        if (
          topic === 'personal' &&
          known !== personalAtRead &&
          Number(values.personal) < Number(known)
        )
          continue;
        if (
          values[topic] !== known &&
          (options.clock || now() - (sentAt.get(topic) ?? -Infinity) >= minimum[topic])
        ) {
          fingerprints.set(topic, values[topic]);
          sentAt.set(topic, now());
          topics.push(topic);
        }
      }
      const timelineSubjectIds =
        options.clock && topics.includes('timeline') ? values.timelineSubjectIds : undefined;
      const notification = topics.length
        ? `event: change\ndata: ${JSON.stringify({ topics, timelineSubjectIds, ...(timelineSubjectIds ? { timelineWindow: values.timelineWindow, timelineRanges: values.timelineRanges, calendarChanged: values.calendarChanged } : {}), atMs: now() })}\n\n`
        : null;
      for (const client of clients) {
        if (!client.ready) {
          client.ready = true;
          write(client, 'event: ready\ndata: {}\n\n');
        } else if (notification) write(client, notification);
        else if (now() - client.lastWrite >= 15000) write(client, ': heartbeat\n\n');
      }
      consecutiveFailures = 0;
      lastFailedPeriod = undefined;
      lastSuccessAtMs = now();
    } catch {
      if (period === undefined || period !== lastFailedPeriod) consecutiveFailures++;
      lastFailedPeriod = period;
      for (const client of clients) closeClient(client);
    } finally {
      running = false;
    }
  };
  const poll = (): void => {
    pending ??= tick().finally(() => {
      pending = undefined;
    });
  };
  const detachClock = options.clock?.subscribe('ui-sync', async () => {
    poll();
    await pending;
  });
  const detachHeartbeat = options.clock?.subscribe(
    'sse-heartbeat',
    () => {
      for (const client of clients)
        if (now() - client.lastWrite >= 15000) write(client, ': heartbeat\n\n');
    },
    { everyPulse: true },
  );
  function notify(topic: SyncTopic | SyncTopic[], scope?: Omit<SyncChange, 'topics'>): void {
    if (closed) return;
    const topics = [...new Set(Array.isArray(topic) ? topic : [topic])];
    const frame = `event: change\ndata: ${JSON.stringify({ topics, atMs: now(), ...scope })}\n\n`;
    for (const client of clients) {
      if (!options.authorized(client.owner)) endSession(client);
      else write(client, frame);
    }
  }
  return {
    status: () => ({
      clients: clients.size,
      running,
      failed: consecutiveFailures > 0,
      consecutiveFailures,
      lastRunAtMs,
      lastSuccessAtMs,
    }),
    open(owner: string, response: ServerResponse): boolean {
      if (
        closed ||
        !options.authorized(owner) ||
        clients.size >= 32 ||
        [...clients].filter((client) => client.owner === owner).length >= 4
      )
        return false;
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, private',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      });
      const client: Client = {
        owner,
        response,
        ready: false,
        lastWrite: now(),
        dispose: () => {
          clients.delete(client);
          response.removeListener('close', client.dispose);
          response.removeListener('error', client.dispose);
          if (!clients.size && timer) {
            clearInterval(timer);
            timer = undefined;
          }
        },
      };
      clients.add(client);
      response.once('close', client.dispose);
      response.once('error', client.dispose);
      write(client, 'retry: 3000\n\n');
      if (!clients.has(client)) return true;
      if (!timer && !options.clock) {
        timer = setInterval(poll, options.intervalMs ?? 1000);
        timer.unref();
      }
      poll();
      return true;
    },
    invalidate(topic: FingerprintedTopic): void {
      fingerprints.delete(topic);
    },
    notify,
    notifyFavorites({ subjectId, previousRevision, revision }: FavoriteCommit): void {
      // Only acknowledge a contiguous commit. A gap still needs a global reconciliation.
      if (fingerprints.get('personal') === String(previousRevision))
        fingerprints.set('personal', String(revision));
      notify('personal', { timelineSubjectIds: [subjectId] });
    },
    closeOwner(owner: string): void {
      for (const client of clients) if (client.owner === owner) endSession(client);
    },
    async close(): Promise<void> {
      closed = true;
      detachClock?.();
      detachHeartbeat?.();
      if (timer) clearInterval(timer);
      timer = undefined;
      for (const client of clients) closeClient(client);
      await pending;
    },
  };
}
