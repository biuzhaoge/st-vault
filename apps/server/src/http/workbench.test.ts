import { Writable } from 'node:stream';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { ArchivePort } from '../ports.js';
import type { CoverageResponse, StatusHistoryResponse } from '@st-vault/api-schema';
import { describe, it, expect, vi } from 'vitest';
import { registerWorkbench as registerRoute, type WorkbenchOptions } from './workbench.js';
import type { CalendarArchive } from '../archive/calendar-window.js';

type Archive = Pick<ArchivePort, 'workbenchRow'> &
  Partial<Pick<ArchivePort, 'workbenchRows'>> &
  CalendarArchive;
function registerWorkbench(app: FastifyInstance, archive: Archive, options?: WorkbenchOptions) {
  registerRoute(
    app,
    {
      ...archive,
      workbenchRows:
        archive.workbenchRows ?? (() => Promise.reject(new Error('unexpected overview'))),
    },
    options,
  );
}
const url = '/api/workbench?ids=stripchat:1&from=0&to=3600000&buckets=360';
const coverage = (subjectId = 'stripchat:1'): CoverageResponse => ({
  subjectId,
  fromMs: 0,
  toMs: 3600000,
  unlocatedCount: 2,
  revision: 9,
  buckets: [
    { fromMs: 0, toMs: 1200000, coveredMs: 0, segmentCount: 0 },
    { fromMs: 1200000, toMs: 2400000, coveredMs: 2000, segmentCount: 1 },
  ],
});
const status = (subjectId = 'stripchat:1'): StatusHistoryResponse => ({
  subjectId,
  fromMs: 0,
  toMs: 3600000,
  buckets: [
    {
      fromMs: 0,
      toMs: 1200000,
      durationsMs: { PUBLIC: 700000, PRIVATE: 500000, OFFLINE: 0, UNKNOWN: 0 },
    },
    {
      fromMs: 1200000,
      toMs: 2400000,
      durationsMs: { PUBLIC: 700000, PRIVATE: 0, OFFLINE: 500000, UNKNOWN: 0 },
    },
    {
      fromMs: 2400000,
      toMs: 3600000,
      durationsMs: { PUBLIC: 600000, PRIVATE: 0, OFFLINE: 0, UNKNOWN: 600000 },
    },
  ],
});
const rowData = (id: string) => ({ coverage: coverage(id), status: status(id) });
const basic = (): Archive => ({
  workbenchRow: vi.fn((id: string) => Promise.resolve(rowData(id))),
  workbenchRows: vi.fn((ids: string[]) =>
    Promise.resolve({
      rows: ids.map((subjectId) => ({
        subjectId,
        ...rowData(subjectId),
        pendingRanges: [{ fromMs: 0, toMs: 1 }],
      })),
      tileRows: ids.length,
      occupiedTiles: ids.length,
      pendingTiles: ids.length,
      stepMs: 900000 as const,
    }),
  ),
});
function appFor(archive: Archive, options?: WorkbenchOptions): FastifyInstance {
  const app = Fastify();
  app.setErrorHandler((_error, _request, reply) =>
    reply.code(400).send({ error: 'invalid_request' }),
  );
  registerWorkbench(app, archive, options);
  return app;
}
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
describe('bounded batched workbench reads', () => {
  it('caps directory detail independently of the requested focus precision', async () => {
    const archive = basic();
    const app = appFor(archive);
    try {
      const precise = url.replace('buckets=360', 'buckets=720');
      const response = await app.inject(
        precise.replace('stripchat:1', 'stripchat:1,stripchat:2') + '&overview=1',
      );
      expect(
        response
          .json<{ rows: { pendingRanges: unknown }[] }>()
          .rows.map((row) => row.pendingRanges),
      ).toEqual([[{ fromMs: 0, toMs: 1 }], [{ fromMs: 0, toMs: 1 }]]);
      expect(archive.workbenchRows).toHaveBeenCalledTimes(1);
      expect(vi.mocked(archive.workbenchRows!).mock.calls[0].slice(0, 4)).toEqual([
        ['stripchat:1', 'stripchat:2'],
        0,
        3600000,
        180,
      ]);
      await app.inject(precise);
      expect(vi.mocked(archive.workbenchRow).mock.calls.map((call) => call[3])).toEqual([720]);
    } finally {
      await app.close();
    }
  });
  it('keeps the original overview resolution for a single changed minute', async () => {
    const archive = basic(),
      app = appFor(archive);
    try {
      const target = '/api/workbench?ids=stripchat:1&from=60000&to=120000&buckets=1';
      for (const requested of [900000, 1800000, 3600000]) {
        expect((await app.inject(target + '&overview=1&stepMs=' + requested)).statusCode).toBe(200);
        expect(vi.mocked(archive.workbenchRows!).mock.calls.at(-1)?.at(-1)).toBe(requested);
      }
      expect((await app.inject(target + '&overview=1&stepMs=7200000')).statusCode).toBe(400);
      expect((await app.inject(target + '&overview=1&stepMs=60000')).statusCode).toBe(400);
      expect((await app.inject(target + '&stepMs=7200000')).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
  it('compacts status within each full day for reusable directory blocks', async () => {
    const half = 12 * 3600000;
    const app = appFor({
      ...basic(),
      workbenchRows: ([id]) =>
        Promise.resolve({
          tileRows: 24,
          occupiedTiles: 24,
          pendingTiles: 0,
          stepMs: 900000,
          rows: [
            {
              subjectId: id,
              coverage: coverage(id),
              status: {
                subjectId: id,
                fromMs: 0,
                toMs: 4 * half,
                buckets: [0, half, 2 * half, 3 * half].map((fromMs) => ({
                  fromMs,
                  toMs: fromMs + half,
                  durationsMs: { UNKNOWN: 0, PUBLIC: half, PRIVATE: 0, OFFLINE: 0 },
                })),
              },
            },
          ],
        }),
    });
    try {
      const response = await app.inject(
        '/api/workbench?ids=stripchat:1&from=0&to=' + 4 * half + '&buckets=144&overview=1',
      );
      expect(response.statusCode).toBe(200);
      expect(
        response.json<{ rows: { status: StatusHistoryResponse }[] }>().rows[0].status.buckets,
      ).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
  it('serializes aggregate row reads across requests during media pressure', async () => {
    let active = 0,
      peak = 0;
    const app = appFor(
      {
        workbenchRow: async (id) => {
          active++;
          peak = Math.max(active, peak);
          await tick();
          active--;
          return rowData(id);
        },
      },
      { mediaBusy: () => true },
    );
    try {
      await Promise.all(
        [1, 2].map(() => app.inject(url.replace('stripchat:1', 'stripchat:1,stripchat:2'))),
      );
      expect(peak).toBe(1);
    } finally {
      await app.close();
    }
  });
  it('submits one cancellable archive read for each admitted subject', async () => {
    const app = Fastify();
    const workbenchRow = vi.fn((id: string) =>
      Promise.resolve({ coverage: coverage(id), status: status(id) }),
    );
    registerWorkbench(app, { workbenchRow });
    try {
      const response = await app.inject(url.replace('stripchat:1', 'stripchat:1,stripchat:2'));
      expect(response.statusCode).toBe(200);
      expect(workbenchRow).toHaveBeenCalledTimes(2);
      expect(workbenchRow).toHaveBeenCalledWith(
        'stripchat:2',
        0,
        3600000,
        360,
        false,
        expect.any(AbortSignal),
      );
    } finally {
      await app.close();
    }
  });
  it('requests protection only for the explicitly active deletion subject', async () => {
    const archive = basic(),
      app = appFor(archive);
    try {
      await app.inject(
        url.replace('stripchat:1', 'stripchat:1,stripchat:2') + '&protection=stripchat:2',
      );
      expect(archive.workbenchRow).toHaveBeenCalledWith(
        'stripchat:1',
        0,
        3600000,
        360,
        false,
        expect.any(AbortSignal),
      );
      expect(archive.workbenchRow).toHaveBeenCalledWith(
        'stripchat:2',
        0,
        3600000,
        360,
        true,
        expect.any(AbortSignal),
      );
    } finally {
      await app.close();
    }
  });
  it('carries protection and seen masks in coverage without a separate favorite read', async () => {
    const masks = {
      protectedSpans: [{ fromMs: 1200000, toMs: 1201000 }],
      seenSpans: [{ fromMs: 1200000, toMs: 1200500 }],
    };
    const archive = {
      ...basic(),
      workbenchRow: vi.fn(() =>
        Promise.resolve({ coverage: { ...coverage(), ...masks }, status: status() }),
      ),
      favoriteCoverage: vi.fn(() => Promise.reject(Error('obsolete favorite read'))),
    };
    const app = appFor(archive);
    try {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(200);
      const row = response.json<{ rows: { coverage: CoverageResponse }[] }>().rows[0];
      expect(row.coverage).toMatchObject(masks);
      expect(row).not.toHaveProperty('favoriteCoverage');
      expect(archive.favoriteCoverage).not.toHaveBeenCalled();
      expect(archive.workbenchRow).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
  it('shares row execution capacity across clients while preserving per-request order', async () => {
    const wait = gate();
    let active = 0,
      maximum = 0;
    const read = async <T>(value: T): Promise<T> => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        await wait.promise;
        return value;
      } finally {
        active--;
      }
    };
    const app = appFor(
      { workbenchRow: (id) => read(rowData(id)) },
      { maxRequests: 8, rowConcurrency: 4, totalRowConcurrency: 4 },
    );
    const ids = Array.from({ length: 8 }, (_, i) => `stripchat:${i + 1}`);
    const requests = Array.from({ length: 3 }, () =>
      app.inject(url.replace('stripchat:1', ids.join(','))),
    );
    try {
      await tick();
      expect(maximum).toBe(4);
      wait.release();
      for (const response of await Promise.all(requests)) {
        expect(response.statusCode).toBe(200);
        expect(
          response.json<{ rows: { subjectId: string }[] }>().rows.map((row) => row.subjectId),
        ).toEqual(ids);
      }
      expect(maximum).toBe(4);
    } finally {
      wait.release();
      await Promise.allSettled(requests);
      await app.close();
    }
  });
  it('deduplicates IDs and compacts transmission without changing original windows or source data', async () => {
    const archive = basic(),
      app = appFor(archive),
      original = status();
    try {
      const result = await app.inject(url.replace('stripchat:1', 'stripchat:1,stripchat:1'));
      expect(result.statusCode).toBe(200);
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(archive.workbenchRow).toHaveBeenCalledTimes(1);
      const row = result.json<{
        rows: { coverage: CoverageResponse; status: StatusHistoryResponse }[];
      }>().rows[0];
      expect(row.coverage).toMatchObject({
        fromMs: 0,
        toMs: 3600000,
        unlocatedCount: 2,
        revision: 9,
      });
      expect(row.coverage.buckets).toHaveLength(1);
      expect(row.status.buckets).toEqual([
        {
          fromMs: 0,
          toMs: 2400000,
          durationsMs: { PUBLIC: 1400000, PRIVATE: 500000, OFFLINE: 500000, UNKNOWN: 0 },
        },
        original.buckets[2],
      ]);
      expect(row.status.fromMs).toBe(0);
      expect(row.status.toMs).toBe(3600000);
    } finally {
      await app.close();
    }
  });
  it('rejects invalid and oversized batches before storage work', async () => {
    const archive = basic(),
      app = appFor(archive);
    try {
      const ids = Array.from({ length: 25 }, (_, i) => `stripchat:${i + 1}`).join(',');
      for (const address of [
        url.replace('stripchat:1', ids),
        url.replace('stripchat:1', 'stripchat:0'),
        url.replace('stripchat:1', ''),
        url.replace('buckets=360', 'buckets=721'),
        url.replace('to=3600000', 'to=0'),
        url.replace('to=3600000', 'to=691200001'),
        url + '&extra=1',
      ])
        expect((await app.inject(address)).statusCode).toBe(400);
      expect(archive.workbenchRow).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it('accepts minute windows for both tracks without relaxing upper bounds', async () => {
    const archive = basic(),
      app = appFor(archive);
    try {
      expect((await app.inject(url.replace('to=3600000', 'to=60000'))).statusCode).toBe(200);
      expect(archive.workbenchRow).toHaveBeenCalledWith(
        'stripchat:1',
        0,
        60000,
        360,
        false,
        expect.any(AbortSignal),
      );
      expect((await app.inject(url.replace('to=3600000', 'to=1000'))).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
  it('processes only three rows concurrently and returns every row in input order', async () => {
    const wait = gate();
    let active = 0,
      maximum = 0,
      calls = 0;
    const read = async <T>(value: T): Promise<T> => {
      calls++;
      active++;
      maximum = Math.max(maximum, active);
      try {
        await wait.promise;
        return value;
      } finally {
        active--;
      }
    };
    const app = appFor({
      workbenchRow: (id) => read(rowData(id)),
    });
    const ids = Array.from({ length: 24 }, (_, i) => `stripchat:${i + 1}`),
      result = app.inject(url.replace('stripchat:1', ids.join(',')));
    try {
      await tick();
      expect(calls).toBe(3);
      expect(maximum).toBe(3);
      wait.release();
      const response = await result;
      expect(
        response.json<{ rows: { subjectId: string }[] }>().rows.map((row) => row.subjectId),
      ).toEqual(ids);
      expect(calls).toBe(24);
      expect(maximum).toBe(3);
    } finally {
      wait.release();
      await result;
      await app.close();
    }
  });
  it('rejects the fifth active request and releases capacity only after accepted reads drain', async () => {
    const wait = gate();
    let calls = 0;
    const app = appFor({
      workbenchRow: async (id) => {
        calls++;
        await wait.promise;
        return rowData(id);
      },
    });
    const pending = Array.from({ length: 4 }, () => app.inject(url));
    try {
      await tick();
      expect(calls).toBe(4);
      expect((await app.inject(url)).json()).toEqual({ error: 'workbench_busy' });
      expect(calls).toBe(4);
      wait.release();
      expect((await Promise.all(pending)).every((result) => result.statusCode === 200)).toBe(true);
      expect((await app.inject(url)).statusCode).toBe(200);
    } finally {
      wait.release();
      await Promise.allSettled(pending);
      await app.close();
    }
  });
  it('does not abandon accepted siblings when one query rejects', async () => {
    const wait = gate();
    let settled = false,
      calls = 0;
    const app = appFor({
      workbenchRow: (id) => {
        calls++;
        return id === 'stripchat:1'
          ? Promise.reject(new Error('fixture-failure'))
          : wait.promise.then(() => rowData(id));
      },
    });
    const result = app
      .inject(url.replace('stripchat:1', 'stripchat:1,stripchat:2,stripchat:3,stripchat:4'))
      .then((value) => {
        settled = true;
        return value;
      });
    try {
      await tick();
      expect(calls).toBe(3);
      expect(settled).toBe(false);
      wait.release();
      await result;
      expect(calls).toBe(3);
    } finally {
      wait.release();
      await result;
      await app.close();
    }
  });
  it('preserves the archive failure when a different worker is cancelled in the row queue', async () => {
    const first = gate(),
      nextStarted = gate(),
      failNext = gate();
    const read = vi.fn((id: string) => {
      if (id === 'stripchat:1') return first.promise.then(() => rowData(id));
      nextStarted.release();
      return failNext.promise.then(() => {
        throw Error('METADATA_STORAGE_BUSY');
      });
    });
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      const code = error instanceof Error ? error.message : 'unexpected';
      return reply.code(code === 'METADATA_STORAGE_BUSY' ? 503 : 500).send({ error: code });
    });
    registerWorkbench(app, { workbenchRow: read }, { rowConcurrency: 2, totalRowConcurrency: 1 });
    const result = Promise.resolve(
      app.inject(url.replace('stripchat:1', 'stripchat:1,stripchat:2,stripchat:3')),
    );
    try {
      await tick();
      expect(read).toHaveBeenCalledTimes(1);
      first.release();
      await nextStarted.promise;
      await tick();
      failNext.release();
      const response = await result;
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'METADATA_STORAGE_BUSY' });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      first.release();
      failNext.release();
      await result;
      await app.close();
    }
  });
  it('stops scheduling after real client disconnect and drains those already submitted', async () => {
    const wait = gate();
    let calls = 0;
    let serverSignal: AbortSignal | undefined;
    const archive: Archive = {
      workbenchRow: async (id, _from, _to, _buckets, _protection, signal) => {
        serverSignal = signal;
        calls++;
        await wait.promise;
        return rowData(id);
      },
    };
    const entries: Record<string, unknown>[] = [];
    const app = Fastify({
      genReqId: () => 'workbench-disconnect-fixture',
      logger: {
        stream: new Writable({
          write(chunk: Buffer, _encoding, done) {
            entries.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
            done();
          },
        }),
      },
    });
    registerWorkbench(app, archive, { maxRequests: 1, rowConcurrency: 3, totalRowConcurrency: 1 });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 }),
      controller = new AbortController();
    const ids = Array.from({ length: 24 }, (_, index) => `stripchat:${index + 1}`);
    const request = fetch(origin + url.replace('stripchat:1', ids.join(',')), {
      signal: controller.signal,
    }).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(calls).toBe(1));
      controller.abort();
      await request;
      await vi.waitFor(() => expect(serverSignal?.aborted).toBe(true));
      expect((await app.inject(url)).statusCode).toBe(429);
      let closed = false;
      const closing = app.close().then(() => {
        closed = true;
      });
      await tick();
      expect(closed).toBe(false);
      wait.release();
      await closing;
      expect(calls).toBe(1);
      const timing = entries.filter((entry) => entry.event === 'workbench_batch_timing');
      expect(timing).toHaveLength(1);
      expect(timing[0]).toMatchObject({
        reqId: 'workbench-disconnect-fixture',
        rowsRequested: 24,
        rowsAdmitted: 1,
        rowsBuilt: 0,
        rowsCancelledWhileWaiting: 2,
        abortSource: 'client',
      });
      expect(timing[0].maxRowQueueMs).toBeGreaterThanOrEqual(0);
      expect(timing[0].maxArchiveReadMs).toBeGreaterThanOrEqual(0);
      expect(timing[0].drainMs).toBeGreaterThanOrEqual(0);
    } finally {
      controller.abort();
      wait.release();
      await request;
      await app.close();
    }
  });
});

it('validates one compressed calendar for every row in a multi-subject request', async () => {
  const day = 86400000;
  const archive = {
    ...basic(),
    emptyRecordingDays: vi.fn(() => Promise.resolve([{ fromMs: day, toMs: 9 * day }])),
  };
  const app = appFor(archive);
  try {
    expect(
      (
        await app.inject(
          '/api/workbench?ids=stripchat:1,stripchat:2&from=0&to=' + 10 * day + '&buckets=360',
        )
      ).statusCode,
    ).toBe(200);
    expect(archive.emptyRecordingDays).toHaveBeenCalledTimes(1);
    for (const id of ['stripchat:1', 'stripchat:2'])
      expect(archive.workbenchRow).toHaveBeenCalledWith(
        id,
        0,
        10 * day,
        360,
        false,
        expect.any(AbortSignal),
        [
          { fromMs: 0, toMs: day },
          { fromMs: 9 * day, toMs: 10 * day },
        ],
      );
  } finally {
    await app.close();
  }
});
