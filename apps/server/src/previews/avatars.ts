import path from 'node:path';
import type { ArchivePort } from '../ports.js';

import { createHttp } from '../provider/http.js';
import { coverSource } from '../provider/cover-source.js';
import { PreviewDiskCache } from './disk-cache.js';
import { LibraryImages } from '../library/images.js';
import { createPreviewImageReader, missingImageResponse, previewImageType } from './image-type.js';
import type { BackgroundTask } from '@st-vault/api-schema';
import { DerivativeDiagnostics } from './derivative-diagnostics.js';

/** Only an image request or an explicit retry can start a portrait check. */
export function createSubjectAvatars(options: {
  root: string;
  mediaRoot?: string;
  archive: Pick<ArchivePort, 'getSetting' | 'setSetting' | 'getSubject'> &
    Partial<Pick<ArchivePort, 'withBackgroundReads'>>;

  fetch?: typeof fetch;
  concurrency?: number;
  mediaBusy?: () => boolean;
  publishConcurrency?: number;
}) {
  if (
    !Number.isInteger(options.concurrency ?? 2) ||
    (options.concurrency ?? 2) < 1 ||
    (options.concurrency ?? 2) > 64
  )
    throw Error('INVALID_AVATAR_CONCURRENCY');
  const disk = options.mediaRoot
    ? new LibraryImages(options.mediaRoot, 'avatar', options.publishConcurrency)
    : new PreviewDiskCache(path.join(options.root, 'avatars'), 64 * 1024 ** 2, 2048);
  const jobs = new Map<string, Promise<void>>();
  const queue: (() => Promise<void>)[] = [];
  let active = 0;
  const failures = new Map<
    string,
    {
      source: string | null;
      attempts: number;
      consecutiveFailures: number;
      retryAt: number;
      missing: boolean;
    }
  >();
  const diagnostics = new DerivativeDiagnostics();
  const controller = new AbortController();
  const readImage = createPreviewImageReader(
    createHttp({
      fetch: options.fetch,
      timeoutMs: 5000,
      allow: (url) => coverSource(url.href) !== null,
    }),
  );
  let lastRunAtMs: number | null = null,
    lastSuccessAtMs: number | null = null;
  const process = async (id: string, previous: Uint8Array | null) => {
    lastRunAtMs = Date.now();
    let source: string | null = null;
    try {
      source = coverSource(await options.archive.getSetting(`preview.avatar-source.${id}`));
      if (!source) {
        failures.delete(id);
        return;
      }
      const key = `avatar:${id}`,
        versionKey = `preview.avatar-version.${id}`;

      if (
        previous &&
        previewImageType(previous) &&
        (await options.archive.getSetting(versionKey)) === source
      ) {
        failures.delete(id);
        return;
      }
      if (!(await options.archive.getSubject(id, { activity: false }))) {
        failures.delete(id);
        return;
      }
      const bytes = await readImage(source, controller.signal);
      const canPublish = async () =>
        Boolean(await options.archive.getSubject(id, { activity: false }));
      if (!previous || !Buffer.from(previous).equals(bytes)) {
        const written =
          disk instanceof LibraryImages
            ? await disk.put(key, bytes, canPublish)
            : await disk.put(key, bytes);
        if (!written) {
          if (!(await canPublish())) {
            failures.delete(id);
            return;
          }
          throw Error('AVATAR_CACHE_WRITE_FAILED');
        }
      }
      await options.archive.setSetting(versionKey, source);
      failures.delete(id);
    } catch (error) {
      if (!controller.signal.aborted) {
        const previous = failures.get(id);
        const attempts = Math.min(7, (previous?.attempts ?? 0) + 1);
        const previousFailures = previous?.source === source ? previous.consecutiveFailures : 0;
        const missing = missingImageResponse(error);
        failures.set(id, {
          source,
          attempts,
          consecutiveFailures: missing ? 0 : Math.min(previousFailures + 1, 7),
          retryAt: Date.now() + Math.min(300000, 5000 * 2 ** (attempts - 1)),
          missing,
        });
        if (!missing)
          diagnostics.record(
            'avatar_refresh_failed',
            error,
            'warn',
            source ? new URL(source).hostname : undefined,
          );
      }
    }
  };
  const issues = () => [...failures.values()].filter((failure) => !failure.missing);
  function drain() {
    while (queue.length && active < (options.mediaBusy?.() ? 1 : (options.concurrency ?? 2))) {
      active++;
      void queue.shift()!().finally(() => {
        active--;
        drain();
      });
    }
  }
  function request(id: string, previous: Uint8Array | null, manual = false) {
    const existing = jobs.get(id);
    if (existing) return existing;
    const failure = failures.get(id);
    if (
      controller.signal.aborted ||
      jobs.size >= 2048 ||
      (failure && failure.retryAt > Date.now() && (!manual || failure.missing))
    )
      return Promise.resolve();
    const job = new Promise<void>((resolve, reject) => {
      queue.push(async () => {
        try {
          if (!controller.signal.aborted) {
            const run = () => process(id, previous);
            await (options.archive.withBackgroundReads?.(run) ?? run());
            if (!failures.has(id)) lastSuccessAtMs = Date.now();
          }
          resolve();
        } catch (error) {
          reject(
            error instanceof Error ? error : new Error('AVATAR_REFRESH_FAILED', { cause: error }),
          );
        } finally {
          jobs.delete(id);
        }
      });
    });
    jobs.set(id, job);
    drain();
    return job;
  }
  return {
    status: (): BackgroundTask => {
      const outstanding = issues();
      const failed = outstanding.length;
      return {
        id: 'avatar-sync',
        group: 'sync',
        state: active ? 'running' : failed ? 'retrying' : queue.length ? 'waiting' : 'idle',
        pending: new Set([
          ...jobs.keys(),
          ...[...failures].filter(([, item]) => !item.missing).map(([id]) => id),
        ]).size,
        failed,
        consecutiveFailures: Math.max(0, ...outstanding.map((issue) => issue.consecutiveFailures)),
        lastRunAtMs,
        lastSuccessAtMs,
        nextRunAtMs: null,
        error: failed ? 'avatar_refresh_partial' : null,
      };
    },
    read: async (id: string): Promise<Uint8Array | null> => {
      if (controller.signal.aborted || !/^stripchat:[1-9]\d*$/.test(id)) return null;
      const key = 'avatar:' + id;
      const previous = await disk.get(key);
      const valid = previous && previewImageType(previous) ? previous : null;
      const job = request(id, valid);
      if (valid) {
        void job.catch((error: unknown) => diagnostics.record('avatar_refresh_failed', error));
        return valid;
      }
      await job;
      const bytes = await disk.get(key);
      return bytes && previewImageType(bytes) ? bytes : null;
    },
    refresh: async () => {
      await Promise.all(
        [...failures]
          .filter(([, item]) => !item.missing)
          .map(async ([id]) => {
            await request(id, await disk.get('avatar:' + id), true);
          }),
      );
      await Promise.all(jobs.values());
    },
    close: async () => {
      controller.abort();
      try {
        await Promise.all(jobs.values());
      } finally {
        failures.clear();
        diagnostics.close();
        await disk.close();
      }
    },
  };
}
