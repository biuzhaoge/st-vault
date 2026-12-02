// Run with the QA image's temporary PostgreSQL and --network none. The mock
// CDN releases the same fMP4 fragments to each real ingress/recording consumer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { Client } from 'pg';
import { openArchive } from '../../build/apps/server/src/archive/index.js';
import { databaseSchema } from '../../build/apps/server/src/database/sql.js';
import { registerWorkbench } from '../../build/apps/server/src/http/workbench.js';
import { createIngressHub } from '../../build/apps/server/src/ingest/index.js';
import { createPreviews } from '../../build/apps/server/src/previews/index.js';
import { getExecutionPolicy } from '../../build/apps/server/src/runtime/execution-policy.js';
import { ffmpegRuntime, generateMedia } from '../../tests/e2e/support/media.mjs';
import { directoryNavigation } from './directory-navigation.mjs';

const profile = process.argv[2] ?? 'overview';
assert(['baseline', 'overview'].includes(profile));
const viewers = Number(process.argv[3] ?? 1);
assert([1, 2].includes(viewers));
const channels = Number(process.argv[4] ?? 6);
assert(Number.isInteger(channels) && channels >= 1 && channels <= 128);
const publicationMs = Number(process.argv[5] ?? 600);
assert([600, 2000].includes(publicationMs));
const policy = getExecutionPolicy();
const fragments = 62,
  day = 86400000;
const base = Math.floor(Date.now() / day) * day - 9 * day;
const subjects = Array.from({ length: Math.max(12, channels) }, (_, i) => ({
  id: 'stripchat:' + (i + 1),
  providerId: i + 1,
  handle: 'synthetic-' + (i + 1),
}));
const root = await mkdtemp(path.join(tmpdir(), 'stv-mixed-'));
const client = new Client({
  user: 'stvault',
  database: 'stvault',
  host: process.env.STV_DATABASE_SOCKET,
  password: process.env.STV_DATABASE_PASSWORD,
});
const app = Fastify({ logger: false });
const controller = new AbortController();
let archive, previews, ingress, runtime, navigation;
let cpuSampler;
const captureTasks = [];
const queue = new Map(),
  completed = new Map(),
  committedAt = new Map(),
  captureTimes = [];
const originalInfo = console.info;
const samples = {
  oneDay: [],
  oneDayFirstRow: [],
  threeDays: [],
  sevenDays: [],
  sevenDaysFirstRow: [],
  oneDayPan: [],
  scrollToNewRows: [],
  returnToRows: [],
  requests: 0,
  responseBytes: 0,
};
const stats = (ms) => {
  assert(ms.length);
  const sorted = [...ms].sort((a, b) => a - b);
  const p = (fraction) => Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 10) / 10;
  return { count: ms.length, p50: p(0.5), p95: p(0.95), max: p(1) };
};
async function counters() {
  // Flush dirty filesystem pages. PostgreSQL dirty shared buffers still follow
  // its ordinary checkpoint policy; measure the WAL position independently.
  const { rows } = await client.query(
    "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),'0/0') AS bytes",
  );
  execFileSync('sync', ['-f', root]);
  const cpu = await readFile('/sys/fs/cgroup/cpu.stat', 'utf8');
  const devices = (await readFile('/sys/fs/cgroup/io.stat', 'utf8')).trim();
  return {
    wal: Number(rows[0].bytes),
    cpuUs: Number(/^usage_usec (\d+)/m.exec(cpu)[1]),
    devices: Object.fromEntries(
      devices
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [dev, ...fields] = line.split(/\s+/);
          return [
            dev,
            Object.fromEntries(
              fields.map((field) => {
                const [key, value] = field.split('=');
                return [key, Number(value)];
              }),
            ),
          ];
        }),
    ),
  };
}
function cpuUsec() {
  return Number(/^usage_usec (\d+)/m.exec(readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8'))[1]);
}
try {
  await client.connect();
  runtime = await ffmpegRuntime();
  const media = await generateMedia(runtime, fragments * 2);
  // Loading the previous release must not require a module it did not ship.
  const pressure =
    profile === 'overview'
      ? new (await import('../../build/apps/server/src/runtime/media-pressure.js')).MediaPressure()
      : undefined;
  const mediaBusy = () => pressure?.busy() ?? false;
  archive = await openArchive({ root, ...policy.archive, mediaPressure: pressure });
  const directorySubjects = subjects.slice(0, 12);
  await archive.upsertSubjects(directorySubjects);
  const { id } = JSON.parse(await readFile(path.join(root, 'media', 'library.json'), 'utf8'));
  const schema = databaseSchema(path.join(root, 'indexes', id));
  await client.query(
    "SELECT set_config('search_path',$1,false),set_config('stv.replay','on',false)",
    [schema + ',public'],
  );
  await client.query(
    `INSERT INTO status_intervals(subject,start,"end",status)
    SELECT id,$1::bigint+i*300000,$1::bigint+i*300000+240000,(ARRAY['PUBLIC','PRIVATE','OFFLINE'])[i%3+1]
    FROM subjects CROSS JOIN generate_series(0,2015) i`,
    [base],
  );
  await client.query(
    `INSERT INTO coverage_minutes(subject,minute,spans,starts,ends,count,covered_ms,start_count,end_count)
    SELECT id,$1::bigint+i*60000,'[[0,60000]]',$2,$3,30,60000,30,30
    FROM subjects CROSS JOIN generate_series(0,10079) i WHERE i%5<4`,
    [
      base,
      ...[0, 2000].map((n) => JSON.stringify(Array.from({ length: 30 }, (_, i) => i * 2000 + n))),
    ],
  );
  await client.query('ANALYZE coverage_minutes; ANALYZE status_intervals');
  if (subjects.length > directorySubjects.length)
    await archive.upsertSubjects(subjects.slice(directorySubjects.length));
  previews = createPreviews({
    archive,
    ...policy.previews,
    ffmpegPath: process.env.STV_QA_DECODE_FFMPEG,
    cacheRoot: path.join(root, 'jobs', id),
    mediaRoot: path.join(root, 'media'),
    mediaBusy,
    onOldestQueued: pressure?.setOldestScreenshot,
  });
  registerWorkbench(app, archive, {
    maxRequests: Math.max(4, Math.min(16, Math.floor(policy.networkConcurrency / 4))),
    rowConcurrency: 3,
    totalRowConcurrency: Math.max(
      3,
      Math.min(8, Math.floor(policy.database.interactiveConnections / 2)),
    ),
    mediaBusy,
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  navigation = await directoryNavigation(origin, profile === 'overview');
  const counts = Array(channels).fill(0);
  let clockStart = Infinity;
  const captureStart = base + 8 * day;
  ingress = createIngressHub({
    provider: { status: async () => 'PUBLIC' },
    hlsEdges: ['mixed.invalid'],
    allowedMediaHosts: ['mixed.invalid'],
    reloadMs: 200,
    fetch: async (input) => {
      const url = new URL(typeof input === 'string' ? input : (input.url ?? input.href));
      if (url.pathname.endsWith('_auto.m3u8'))
        return new Response(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=640x360\n/hls/main.m3u8\n',
        );
      if (url.pathname.endsWith('.m3u8')) {
        const last = Math.min(
          fragments - 1,
          Math.max(0, Math.floor((performance.now() - clockStart) / publicationMs)),
        );
        const first = Math.max(0, last - 7);
        const lines = [
          '#EXTM3U',
          '#EXT-X-VERSION:7',
          '#EXT-X-TARGETDURATION:2',
          '#EXT-X-MEDIA-SEQUENCE:' + first,
          '#EXT-X-MAP:URI="init.mp4"',
        ];
        for (let i = first; i <= last; i++)
          lines.push(
            '#EXT-X-PROGRAM-DATE-TIME:' + new Date(captureStart + i * 2000).toISOString(),
            '#EXTINF:2,',
            'seg' + i + '.m4s',
          );
        if (last === fragments - 1) lines.push('#EXT-X-ENDLIST');
        return new Response(lines.join('\n') + '\n');
      }
      const match = /seg(\d+)\.m4s$/.exec(url.pathname);
      const bytes = media.files.get(
        match ? media.segments[Number(match[1]) % media.segments.length].name : 'init.mp4',
      );
      return new Response(bytes, { headers: { 'content-type': 'video/mp4' } });
    },
  });
  console.info = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('{"event":"screenshot_generated"')) {
      const event = JSON.parse(args[0]);
      queue.set(event.unitId, event.queueMs);
      completed.set(event.unitId, performance.now());
    }
    originalInfo(...args);
  };
  const until = async (predicate, label, ms) => {
    const deadline = performance.now() + ms;
    while (!(await predicate())) {
      if (performance.now() >= deadline)
        throw new Error(label + ' timed out; captures=' + counts + ' screenshots=' + queue.size);
      await delay(100);
    }
  };
  await until(async () => (await previews.jobs()).mode === 'realtime', 'screenshot worker', 30000);
  const before = await counters();
  const start = performance.now();
  const cpuIntervals = [];
  let lastCpu = before.cpuUs,
    lastTime = start;
  cpuSampler = setInterval(() => {
    const current = cpuUsec(),
      at = performance.now();
    cpuIntervals.push((current - lastCpu) / ((at - lastTime) * 10 * policy.cpuCount));
    lastTime = at;
    lastCpu = current;
  }, 1000);
  for (const [i, subject] of subjects.slice(0, channels).entries()) {
    captureTasks.push(
      ingress.capture(
        subject,
        {
          commit: async (input) => {
            assert.equal(Number(input.sourceSequence), counts[i], 'per-channel sequence gap');
            const at = performance.now();
            const segment = await archive.commit(input);
            committedAt.set(segment.id, performance.now());
            const elapsed = performance.now() - at;
            captureTimes.push(elapsed);
            counts[i]++;
            return segment;
          },
        },
        controller.signal,
      ),
    );
  }
  const captureDone = Promise.all(captureTasks);
  await Promise.race([
    until(() => counts.every((n) => n >= 1), 'capture startup', 15000),
    captureDone,
  ]);
  clockStart = performance.now();
  await Promise.all(
    Array.from({ length: viewers }, async (_, index) => {
      const ids = directorySubjects.map((s) => s.id);
      if (index) ids.reverse();
      for (let i = 0; i < 24; i++) {
        await delay(Math.max(0, clockStart + index * 260 + i * 1500 - performance.now()));
        await navigation.run(ids, base, day, samples);
      }
    }),
  );
  await Promise.race([
    captureDone,
    until(
      () => counts.every((n) => n === fragments),
      'last fragment',
      Math.max(0, clockStart + (fragments - 1) * publicationMs - performance.now()) + 60000,
    ),
  ]);
  assert.deepEqual(counts, Array(channels).fill(fragments));
  const expected = (
    await Promise.all(
      subjects.slice(0, channels).map((s) => archive.snapshotUnits(s.id, undefined, 128)),
    )
  ).flatMap((page) => page.items.map((item) => item.unitId));
  assert.equal(expected.length, channels * Math.ceil(fragments / 30));
  await until(() => expected.every((unit) => completed.has(unit)), 'screenshot drain', 120000);
  assert.equal(completed.size, expected.length);
  const after = await counters();
  const devices = Object.fromEntries(
    Object.entries(after.devices).map(([dev, fields]) => [
      dev,
      Object.fromEntries(
        Object.entries(fields).map(([field, value]) => [
          field,
          value - (before.devices[dev]?.[field] ?? 0),
        ]),
      ),
    ]),
  );
  const { requests, responseBytes, ...views } = samples;
  const ready = expected.map((id) => {
    assert(committedAt.has(id), 'A recording unit must reference its first fragment');
    return completed.get(id) - committedAt.get(id);
  });
  console.log(
    JSON.stringify({
      event: 'recording_workbench_benchmark',
      profile,
      viewers,
      channels,
      fragments,
      publicationMs,
      commits: counts.reduce((a, b) => a + b, 0),
      recordingCommitMs: stats(captureTimes),
      screenshots: expected.length,
      queueMs: stats([...queue.values()]),
      firstFragmentToJpegMs: stats(ready),
      requests,
      responseBytes,
      timelineMs: Object.fromEntries(
        Object.entries(views).map(([key, list]) => [key, stats(list)]),
      ),
      cpuSeconds: (after.cpuUs - before.cpuUs) / 1e6,
      cpuQuotaPercent: stats(cpuIntervals),
      walBytes: after.wal - before.wal,
      elapsedSeconds: (performance.now() - start) / 1000,
      devices,
      samples: {
        ...views,
        queue: [...queue.values()],
        firstFragmentToJpeg: ready,
        recordingCommit: captureTimes,
        cpuQuotaPercent: cpuIntervals,
      },
    }),
  );
} finally {
  clearInterval(cpuSampler);
  console.info = originalInfo;
  controller.abort();
  await ingress?.close();
  await Promise.allSettled(captureTasks);
  await app.close();
  await navigation?.close();
  await previews?.close();
  await archive?.close();
  await client.end();
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
}
