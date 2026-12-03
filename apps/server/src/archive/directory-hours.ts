import type { BackgroundTask, DirectoryStepMs, MediaTimeRange } from '@st-vault/api-schema';
import type { SqlDatabase } from '../database/sql.js';
import type { createCoverageReader } from './coverage-reader.js';
import { initializeDirectoryHourSchema } from './directory-hour-schema.js';
import { readStatusHistory } from './status-history.js';
import { readUnitFootprints, type FootprintWindow } from './unit-footprints.js';

const HOUR = 3600000;
const HALF = 1800000;
const GROUP = 48;
const stores = new WeakMap<SqlDatabase, DirectoryHours>();
interface HourKey {
  subject: string;
  hour: number;
}
interface RequestedHour extends HourKey {
  published: boolean;
}
export type { DirectoryQuarter } from './directory-tile-codec.js';
import {
  emptyQuarter,
  markOffsets,
  unpack,
  mergeTiles,
  type DirectoryQuarter,
  type StoredQuarter,
} from './directory-tile-codec.js';
const keyOf = (subject: string, hour: number) => `${subject}/${hour}`;
const floorHour = (time: number) => Math.floor(time / HOUR) * HOUR;

export async function readDirectoryTiles(
  db: SqlDatabase,
  ids: readonly string[],
  ranges: readonly MediaTimeRange[],
  stepMs: DirectoryStepMs,
  footprintIds: readonly string[] = [],
) {
  const subjects = await db
    .prepare(
      `SELECT s.id,s.unlocated AS "unlocatedCount",p.next_hour AS frontier,
    (SELECT revision FROM counters WHERE id=1) AS revision FROM subjects s
    LEFT JOIN directory_hour_progress p ON p.subject=s.id
    WHERE s.id IN(SELECT jsonb_array_elements_text(?::jsonb))`,
    )
    .all<{ id: string; unlocatedCount: number; frontier: number | null; revision: number }>(
      JSON.stringify(ids),
    );
  const records = await db
    .prepare(
      `WITH windows AS MATERIALIZED (
    SELECT DISTINCT generate_series(r."fromMs"/$3::bigint*$3,(r."toMs"-1)/$3*$3,$3) AS start
    FROM jsonb_to_recordset($1::jsonb) r("fromMs" bigint,"toMs" bigint)
  ) SELECT s.id AS subject,w.start,t.ready,t.cells,h.legacy,h.built,
    CASE WHEN t.ready IS NULL AND $3=1800000 THEN EXISTS(SELECT 1 FROM directory_tiles q
      WHERE q.subject=s.id AND q.step=900000 AND q.start>=w.start AND q.start<w.start+$3) ELSE false END AS missing_half
    FROM jsonb_array_elements_text($2::jsonb) s(id) CROSS JOIN windows w
    LEFT JOIN LATERAL (SELECT ready,cells FROM directory_tiles
      WHERE subject=s.id AND step=$3 AND start=w.start LIMIT 1) t ON true
    LEFT JOIN LATERAL (SELECT bool_or(ready IN(3,6) OR cells IS NOT NULL) AS legacy,
      count(*) FILTER(WHERE ready IN(7,8,9))=GREATEST(1,$3/3600000) AS built
      FROM directory_hours WHERE t.ready IS NULL AND subject=s.id
        AND hour>=w.start/3600000*3600000 AND hour<w.start+$3) h ON true
    ORDER BY s.id,w.start`,
    )
    .all<{
      subject: string;
      start: number;
      ready: number | null;
      cells: StoredQuarter[] | null;
      legacy: boolean;
      missing_half: boolean;
      built: boolean;
    }>(JSON.stringify(ranges), JSON.stringify(ids), stepMs);
  const bySubject = new Map(subjects.map((s) => [s.id, s]));
  const tiles: { subject: string; start: number; cell: DirectoryQuarter }[] = [];
  const pending: { subject: string; start: number; published?: true }[] = [];
  const requests = new Map<string, RequestedHour>();
  const visibilityChanges = new Map<string, MediaTimeRange[]>();
  for (const row of records) {
    const subj = bySubject.get(row.subject);
    if (!subj) continue;
    if (row.ready === 4) {
      const runs = visibilityChanges.get(row.subject) ?? [];
      const last = runs.at(-1);
      if (last?.toMs === row.start) last.toMs += stepMs;
      else runs.push({ fromMs: row.start, toMs: row.start + stepMs });
      visibilityChanges.set(row.subject, runs);
    }
    if (row.ready === 2 || row.ready === 3) {
      if (row.cells?.length)
        tiles.push({ subject: row.subject, start: row.start, cell: unpack(row.cells)[0] });
      if (row.ready === 2) continue;
    }
    if (row.ready === null && row.built && !row.missing_half) continue;
    if (
      row.ready === null &&
      !row.legacy &&
      !row.missing_half &&
      subj.frontier !== null &&
      (subj.frontier === -1 || row.start + stepMs <= subj.frontier)
    )
      continue;
    pending.push({
      subject: row.subject,
      start: row.start,
      ...(row.ready === 3 ? { published: true as const } : {}),
    });
    for (let hour = floorHour(row.start); hour < row.start + stepMs; hour += HOUR) {
      const key = keyOf(row.subject, hour);
      if (row.ready !== 3 || !requests.has(key))
        requests.set(key, { subject: row.subject, hour, published: row.ready === 3 });
    }
  }
  stores.get(db)?.request([...requests.values()]);
  const windows: FootprintWindow[] = [];
  for (const { id } of subjects) {
    const changed = visibilityChanges.get(id) ?? [];
    const requested = footprintIds.includes(id);
    if (!requested && !changed.length) continue;
    for (const range of ranges) {
      // Keep disconnected calendar windows separate, even inside the same tile.
      for (const run of requested ? [range] : changed) {
        const fromMs = Math.max(range.fromMs, run.fromMs),
          toMs = Math.min(range.toMs, run.toMs);
        if (fromMs < toMs)
          windows.push({
            subject: id,
            fromMs,
            toMs,
            budget: 4 * Math.ceil((toMs - fromMs) / stepMs),
          });
      }
    }
  }
  const footprints = windows.length ? await readUnitFootprints(db, windows, 'visible') : undefined;
  return {
    subjects: subjects.map(({ id, unlocatedCount, revision }) => {
      const ranges = footprints?.get(id);
      return {
        id,
        unlocatedCount,
        ...(ranges && { visibleUnitRanges: ranges.map((range) => ({ ...range, revision })) }),
      };
    }),
    revision: subjects[0]?.revision ?? 0,
    stepMs,
    tiles,
    pending,
    sqlRows: records.length,
  };
}

export class DirectoryHours {
  private readonly queue = new Map<string, HourKey>();
  private readonly refreshQueue = new Map<string, HourKey>();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private busy?: () => boolean;
  private scheduled = Infinity;
  private probedAt = 0;
  private changedWhileRunning = false;
  private migrateAfter = 0;
  private migrationAttempt: number | null = null;
  private migrationSuccess: number | null = null;
  private migrationError = false;
  private lastMigrationTurn = 0;
  constructor(
    private readonly db: SqlDatabase,
    private readonly coverage: ReturnType<typeof createCoverageReader>,
  ) {}
  async initialize(): Promise<void> {
    await this.db.transaction(() => initializeDirectoryHourSchema(this.db));
    stores.set(this.db, this);
  }
  async migrationStatus(): Promise<BackgroundTask> {
    const counts = await this.db
      .prepare(
        `SELECT count(*) AS total,count(*) FILTER(WHERE done) AS processed
      FROM directory_migration WHERE subject<>''`,
      )
      .get<{ total: number; processed: number }>();
    const total = counts?.total ?? 0,
      processed = counts?.processed ?? 0,
      pending = total - processed;
    return {
      id: 'timeline-index-migration',
      group: 'processing',
      total,
      processed,
      pending,
      state: !pending
        ? 'idle'
        : this.migrationError
          ? 'retrying'
          : this.busy?.()
            ? 'paused'
            : this.migrationAttempt === null
              ? 'waiting'
              : 'running',
      lastRunAtMs: this.migrationAttempt,
      lastSuccessAtMs: this.migrationSuccess,
      error: pending && this.migrationError ? 'timeline_index_migration_failed' : null,
    };
  }
  start(busy: () => boolean): void {
    this.busy = busy;
    this.schedule(500);
  }
  changed(): void {
    if (this.running) this.changedWhileRunning = true;
    this.schedule(Math.max(500, this.probedAt + 2000 - Date.now()));
  }
  private schedule(delay: number): void {
    if (!this.busy || this.running || Date.now() + delay >= this.scheduled) return;
    if (this.timer) clearTimeout(this.timer);
    this.scheduled = Date.now() + delay;
    // Requests can originate inside a borrowed read-only transaction. The timer
    // must acquire its own background connection after that request is gone.
    this.timer = this.db.postgres.detached(() =>
      setTimeout(() => {
        this.scheduled = Infinity;
        let next = 60000;
        this.running = this.db.postgres
          .inLane('background', async () => {
            if (await this.buildRequested(this.busy?.() ? 4 : GROUP)) next = 50;
            else {
              const pressure = this.busy?.();
              const migrate = !pressure && Date.now() >= this.migrateAfter;
              this.probedAt = Date.now();
              if (await this.backfill(migrate)) next = pressure ? 2000 : 300;
              else if (migrate) this.migrateAfter = Date.now() + 60000;
              else next = pressure ? 5000 : Math.max(1000, this.migrateAfter - Date.now());
            }
          })
          .catch((error: unknown) => {
            console.error('directory_hours_build_failed', error);
            next = 30000;
          })
          .finally(() => {
            this.running = undefined;
            if (this.changedWhileRunning) {
              next = Math.min(next, Math.max(500, this.probedAt + 2000 - Date.now()));
              this.changedWhileRunning = false;
            }
            this.schedule(this.queue.size || this.refreshQueue.size ? Math.min(next, 100) : next);
          });
      }, delay),
    );
    this.timer.unref();
  }
  async close(): Promise<void> {
    this.busy = undefined;
    if (this.timer) clearTimeout(this.timer);
    stores.delete(this.db);
    await this.running;
  }
  request(keys: RequestedHour[]): void {
    for (const k of keys) {
      const id = keyOf(k.subject, k.hour);
      if (this.queue.has(id)) continue;
      if (k.published && this.refreshQueue.has(id)) continue;
      this.refreshQueue.delete(id);
      if (this.queue.size + this.refreshQueue.size >= 4096) {
        if (this.refreshQueue.size)
          this.refreshQueue.delete(this.refreshQueue.keys().next().value!);
        else if (k.published) continue;
        else this.queue.delete(this.queue.keys().next().value!);
      }
      (k.published ? this.refreshQueue : this.queue).set(id, k);
    }
    if (keys.length) this.schedule(0);
  }
  async buildRequested(limit = GROUP): Promise<boolean> {
    // Only cold intervals show a gap on screen. Never let a stale color refresh delay one.
    const queue = this.queue.size ? this.queue : this.refreshQueue;
    const first = queue.values().next().value;
    if (!first) return false;
    let last = first.hour;
    while (last - first.hour < (limit - 1) * HOUR && queue.has(keyOf(first.subject, last + HOUR)))
      last += HOUR;
    for (let hour = first.hour; hour <= last; hour += HOUR)
      queue.delete(keyOf(first.subject, hour));
    await this.build(first.subject, first.hour, last + HOUR);
    return true;
  }
  private async build(subject: string, from: number, to: number, force = false): Promise<void> {
    const db = this.db,
      q = 900000;
    from = floorHour(from);
    to = Math.ceil(to / HOUR) * HOUR;
    const claimed = await db.transaction(async () => {
      await db
        .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text,864034))')
        .get(subject);
      return db
        .prepare(
          `INSERT INTO directory_hours AS h(subject,hour,ready)
        SELECT s.id,start,CASE WHEN p.next_hour=-1 OR start+3600000<=p.next_hour THEN 9 ELSE 1 END
        FROM subjects s LEFT JOIN directory_hour_progress p ON p.subject=s.id
        CROSS JOIN generate_series(?::bigint,?::bigint-1,3600000) start WHERE s.id=?
        ON CONFLICT(subject,hour) DO UPDATE SET ready=CASE WHEN h.ready IN(7,8,9) THEN 9 ELSE 1 END
        WHERE h.ready<>7 OR ?::boolean OR EXISTS(SELECT 1 FROM directory_tiles child
          WHERE child.subject=h.subject AND child.step=900000 AND child.start>=h.hour AND child.start<h.hour+3600000
          AND NOT EXISTS(SELECT 1 FROM directory_tiles parent WHERE parent.subject=h.subject AND parent.step=1800000
            AND parent.start=child.start/1800000*1800000)) RETURNING hour,cells,ready`,
        )
        .all<{ hour: number; cells: StoredQuarter[] | null; ready: number }>(
          from,
          to,
          subject,
          String(force),
        );
    });
    if (!claimed.length) return;
    interface Tile {
      start: number;
      cells: StoredQuarter[];
    }
    const result = await db.postgres.transaction(
      async () => {
        if (!(await db.prepare('SELECT 1 FROM subjects WHERE id=?').get(subject))) return [];
        const existing = await db
          .prepare(
            `SELECT start,ready FROM directory_tiles WHERE subject=? AND step=900000 AND start>=? AND start<?`,
          )
          .all<{ start: number; ready: number }>(subject, from, to);
        const ready = new Map(existing.map((t) => [t.start, t.ready]));
        const source: number[] = [],
          result: Tile[] = [];
        for (const h of claimed.sort((a, b) => a.hour - b.hour)) {
          const legacy = h.cells ? unpack(h.cells) : undefined;
          for (let i = 0; i < 4; i++) {
            const start = h.hour + i * q,
              state = ready.get(start);
            if (state === 2 || (state === undefined && h.ready === 9)) continue;
            if (state === undefined && legacy)
              result.push({ start, cells: mergeTiles([legacy[i]]) });
            else source.push(start);
          }
        }
        // A new directory window may contain several already-published quarters.
        // Read only contiguous dirty runs; extending a recording reads one quarter.
        for (let j = 0; j < source.length;) {
          const begin = source[j++];
          let end = begin + q;
          while (j < source.length && source[j] === end) {
            j++;
            end += q;
          }
          const n = (end - begin) / q;
          const cov = await this.coverage({
            id: subject,
            from: begin,
            to: end,
            buckets: n,
            directoryMarks: true,
          });
          const status = await readStatusHistory(db, subject, begin, end, n, end);
          for (const [i, b] of cov.buckets.entries()) {
            const times = status.buckets[i].durationsMs;
            const lo = b.mediaFromMs ?? b.fromMs,
              hi = b.mediaToMs ?? b.toMs;
            const cell: DirectoryQuarter = {
              ...emptyQuarter,
              fromMs: b.mediaFromMs ?? null,
              toMs: b.mediaToMs ?? null,
              coveredMs: b.coveredMs,
              publicMs: times.PUBLIC,
              privateMs: times.PRIVATE,
              offlineMs: times.OFFLINE,
            };
            if (b.coveredMs) {
              for (const [key, spans] of [
                ['seen', cov.seenSpans],
                ['unread', cov.unreadSpans],
                ['favorite', cov.favoriteSpans],
              ] as const) {
                const offsets = markOffsets(spans, lo, hi);
                cell[key] = !!offsets.length || (key === 'unread' && !cov.unreadSpans);
                if (
                  offsets.length &&
                  !(offsets.length === 2 && offsets[0] === 0 && offsets[1] === hi - lo)
                ) {
                  const ranges: MediaTimeRange[] = [];
                  for (let k = 0; k < offsets.length; k += 2)
                    ranges.push({ fromMs: lo + offsets[k], toMs: lo + offsets[k + 1] });
                  cell[`${key}Spans`] = ranges;
                }
              }
            }
            result.push({ start: begin + i * q, cells: mergeTiles([cell]) });
          }
        }
        return result;
      },
      { lane: 'background', readOnly: true, repeatableRead: true },
    );
    await db.transaction(async () => {
      await db
        .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text,864034))')
        .get(subject);
      const committed = await db
        .prepare(
          `UPDATE directory_hours SET ready=7,cells=NULL
        WHERE subject=? AND ready IN(1,9) AND hour IN(SELECT value::bigint FROM jsonb_array_elements_text(?::jsonb)) RETURNING hour`,
        )
        .all<{ hour: number }>(subject, JSON.stringify(claimed.map((h) => h.hour)));
      if (!committed.length) return;
      const accepted = new Set(committed.map((h) => h.hour));
      const write = async (step: number, tiles: Tile[]) => {
        if (!tiles.length) return;
        await db
          .prepare(
            `INSERT INTO directory_tiles(subject,step,start,ready,cells)
          SELECT ?::text,?::integer,x.start,2,x.cells FROM jsonb_to_recordset(?::jsonb) x(start bigint,cells jsonb)
          ON CONFLICT(subject,step,start) DO UPDATE SET ready=2,cells=excluded.cells`,
          )
          .run(subject, step, JSON.stringify(tiles));
      };
      await write(
        q,
        result.filter((r) => accepted.has(floorHour(r.start))),
      );
      const halves = [...accepted].flatMap((h) => [h, h + HALF]);
      const parts = await db
        .prepare(
          `SELECT start,cells,ready FROM directory_tiles WHERE subject=? AND step=900000
        AND start>=? AND start<? ORDER BY start`,
        )
        .all<Tile & { ready: number }>(subject, from, to);
      const children = new Map(
        parts.map((t) => [t.start, t.ready === 2 ? unpack(t.cells)[0] : null]),
      );
      const known = new Set(
        (
          await db
            .prepare(
              'SELECT hour FROM directory_hours WHERE subject=? AND hour>=? AND hour<? AND ready IN(7,8,9)',
            )
            .all<{ hour: number }>(subject, from, to)
        ).map((r) => r.hour),
      );
      for (const step of [HALF, HOUR]) {
        const output: Tile[] = [];
        for (const parent of step === HOUR ? accepted : halves) {
          const cells: DirectoryQuarter[] = [];
          for (let at = parent; at < parent + step; at += q) {
            const c = children.get(at);
            if (c) cells.push(c);
            else if (c === undefined && known.has(floorHour(at))) cells.push(emptyQuarter);
          }
          if (cells.length === step / q) output.push({ start: parent, cells: mergeTiles(cells) });
        }
        await write(step, output);
      }
      // The completed hour receipt proves absent child keys empty. Keep sparse
      // histories sparse on disk as well as on the wire.
      await db
        .prepare(
          "DELETE FROM directory_tiles WHERE subject=? AND start>=? AND start<? AND step IN(900000,1800000,3600000) AND ready=2 AND cells='[]'::jsonb",
        )
        .run(subject, from, to);
    });
  }
  private lastDirtySubject = '';
  private async migrateLayout(): Promise<boolean> {
    const job = await this.db
      .prepare(
        `SELECT m.subject,m.cursor_hour,m.fence
      FROM directory_migration m LEFT JOIN directory_hour_progress p ON p.subject=m.subject
      WHERE NOT m.done AND (m.cursor_hour<m.fence OR p.next_hour=-1)
      ORDER BY m.subject LIMIT 1`,
      )
      .get<{ subject: string; cursor_hour: number; fence: number }>();
    if (!job) return false;
    this.migrationAttempt = Date.now();
    try {
      const { subject, fence, cursor_hour: cursor } = job;
      const hours = await this.db
        .prepare(
          `SELECT hour FROM directory_hours
        WHERE subject=? AND hour>? AND hour<=? ORDER BY hour LIMIT ?`,
        )
        .all<{ hour: number }>(subject, cursor, fence, GROUP);
      if (hours.length) {
        let last = hours[0].hour;
        for (const row of hours.slice(1)) {
          if (row.hour !== last + HOUR) break;
          last = row.hour;
        }
        await this.build(subject, hours[0].hour, last + HOUR, true);
        await this.db
          .prepare(
            `UPDATE directory_migration SET cursor_hour=$1
          WHERE subject=$2 AND cursor_hour=$3 AND NOT done AND NOT EXISTS(
          SELECT 1 FROM directory_hours h WHERE h.subject=$2 AND h.hour>$3 AND h.hour<=$1 AND h.ready<>7)`,
          )
          .run(last, subject, cursor);
      } else if (cursor < fence) {
        await this.db
          .prepare(
            'UPDATE directory_migration SET cursor_hour=fence WHERE subject=? AND cursor_hour=?',
          )
          .run(subject, cursor);
      } else {
        // Keep obsolete two-hour rows until this subject's baseline is
        // published; retire them in bounded pages before counting completion.
        await this.db.transaction(async () => {
          await this.db
            .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text,864034))')
            .get(subject);
          const removed = await this.db
            .prepare(
              `DELETE FROM directory_tiles WHERE subject=$1 AND step=7200000
            AND start IN(SELECT start FROM directory_tiles WHERE subject=$1 AND step=7200000 ORDER BY start LIMIT 256)`,
            )
            .run(subject);
          if (removed.changes < 256)
            await this.db
              .prepare(
                `UPDATE directory_migration SET done=true
            WHERE subject=$1 AND cursor_hour=fence AND EXISTS(SELECT 1 FROM directory_hour_progress p
            WHERE p.subject=$1 AND p.next_hour=-1)`,
              )
              .run(subject);
        });
      }
      this.migrationError = false;
      this.migrationSuccess = Date.now();
      return true;
    } catch (error) {
      this.migrationError = true;
      throw error;
    }
  }
  async backfill(migrate = true): Promise<boolean> {
    // A steady recording workload must not monopolize every eligible idle turn.
    if (migrate && Date.now() - this.lastMigrationTurn >= 2000) {
      this.lastMigrationTurn = Date.now();
      if ((await this.migrateLayout()) || (await this.backfillBaseline())) return true;
    }
    const dirty = await this.db
      .prepare(
        `SELECT subject,hour FROM (
      (SELECT subject,hour,0 AS cycle FROM directory_hours WHERE ready IN(0,1,8,9) AND subject>?
        ORDER BY subject,hour DESC LIMIT 1) UNION ALL
      (SELECT subject,hour,1 AS cycle FROM directory_hours WHERE ready IN(0,1,8,9) AND subject<=?
        ORDER BY subject,hour DESC LIMIT 1)) x ORDER BY cycle LIMIT 1`,
      )
      .get<HourKey>(this.lastDirtySubject, this.lastDirtySubject);
    if (dirty) {
      this.lastDirtySubject = dirty.subject;
      await this.build(dirty.subject, dirty.hour, dirty.hour + HOUR);
      return true;
    }
    if (!migrate) return false;
    if (await this.migrateLayout()) return true;
    return this.backfillBaseline();
  }
  private async backfillBaseline(): Promise<boolean> {
    const legacy = await this.db
      .prepare(
        'SELECT subject,hour FROM directory_hours WHERE ready IN(3,6) ORDER BY hour,subject LIMIT 1',
      )
      .get<HourKey>();
    if (legacy) {
      this.migrationAttempt = Date.now();
      await this.build(legacy.subject, legacy.hour, legacy.hour + GROUP * HOUR);
      return true;
    }
    const next = await this.db
      .prepare(
        `SELECT s.id,COALESCE(p.next_hour,0) AS cursor
      FROM subjects s LEFT JOIN directory_hour_progress p ON p.subject=s.id
      WHERE p.next_hour IS DISTINCT FROM -1 ORDER BY s.id LIMIT 1`,
      )
      .get<{ id: string; cursor: number }>();
    if (!next) return false;
    this.migrationAttempt = Date.now();
    const work = await this.db.transaction(async () => {
      await this.db
        .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text,864034))')
        .get(next.id);
      const current = await this.db
        .prepare(
          'SELECT COALESCE(p.next_hour,0) AS cursor FROM subjects s LEFT JOIN directory_hour_progress p ON p.subject=s.id WHERE s.id=?',
        )
        .get<{ cursor: number }>(next.id);
      if (current?.cursor !== next.cursor) return;
      const row = await this.db
        .prepare(
          `SELECT LEAST(
      (SELECT minute FROM coverage_minutes WHERE subject=$1 AND minute>=$2 ORDER BY minute LIMIT 1),
      (SELECT GREATEST(start,$2) FROM status_intervals WHERE subject=$1 AND "end">$2 ORDER BY "end",start LIMIT 1)
    ) AS at,
      GREATEST((SELECT minute+60000 FROM coverage_minutes WHERE subject=$1 ORDER BY minute DESC LIMIT 1),
        (SELECT "end" FROM status_intervals WHERE subject=$1 ORDER BY "end" DESC LIMIT 1)) AS through`,
        )
        .get<{ at: number | null; through: number | null }>(next.id, next.cursor);
      let cursor = -1;
      let from: number | undefined;
      if (row?.at != null) {
        from = floorHour(row.at);
        cursor = Math.min(
          from + GROUP * HOUR,
          Math.max(from + HOUR, floorHour(Date.now()) + HOUR),
          Math.max(from + HOUR, Math.ceil((row.through ?? from + HOUR) / HOUR) * HOUR),
        );
        // Make the work durable before advancing the scan. A crash or a write
        // that rewinds the frontier cannot lose an unbuilt historical window.
        await this.db
          .prepare(
            `INSERT INTO directory_hours(subject,hour,ready)
        SELECT ?::text,tick,6 FROM generate_series(?::bigint,?::bigint-1,3600000) tick ON CONFLICT DO NOTHING`,
          )
          .run(next.id, from, cursor);
      }
      await this.db
        .prepare(
          `INSERT INTO directory_hour_progress(subject,next_hour) SELECT id,?::bigint FROM subjects WHERE id=?
      ON CONFLICT(subject) DO UPDATE SET next_hour=EXCLUDED.next_hour WHERE directory_hour_progress.next_hour=?::bigint`,
        )
        .run(cursor, next.id, next.cursor);
      return from === undefined ? undefined : { from, to: cursor };
    });
    if (work) await this.build(next.id, work.from, work.to);
    return true;
  }
}
