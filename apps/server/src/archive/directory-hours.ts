import type { MediaTimeRange } from '@st-vault/api-schema';
import type { SqlDatabase } from '../database/sql.js';
import type { createCoverageReader } from './coverage-reader.js';
import { initializeDirectoryHourSchema } from './directory-hour-schema.js';
import { readStatusHistory } from './status-history.js';

const HOUR = 3600000;
const GROUP = 48;
const stores = new WeakMap<SqlDatabase, DirectoryHours>();
interface HourKey {
  subject: string;
  hour: number;
}
export interface DirectoryQuarter {
  fromMs: number | null;
  toMs: number | null;
  coveredMs: number;
  seen: boolean;
  unread: boolean;
  favorite: boolean;
  seenSpans?: MediaTimeRange[];
  unreadSpans?: MediaTimeRange[];
  favoriteSpans?: MediaTimeRange[];
  publicMs: number;
  privateMs: number;
  offlineMs: number;
}
export interface DirectoryHour extends HourKey {
  cells: DirectoryQuarter[];
}
// PostgreSQL returns JSONB via text. Positional tuples avoid serializing nine
// field names per quarter; a known-empty hour occupies a single empty array.
type MarkOffsets = [number[] | null, number[] | null, number[] | null];
type StoredQuarter = [
  number,
  number | null,
  number | null,
  number,
  number,
  number,
  number,
  number,
  MarkOffsets?,
];
const emptyQuarter: DirectoryQuarter = {
  fromMs: null,
  toMs: null,
  coveredMs: 0,
  seen: false,
  unread: false,
  favorite: false,
  publicMs: 0,
  privateMs: 0,
  offlineMs: 0,
};
function expand(offsets: number[], origin: number): MediaTimeRange[] {
  const spans: MediaTimeRange[] = [];
  for (let i = 0; i < offsets.length; i += 2)
    spans.push({ fromMs: origin + offsets[i], toMs: origin + offsets[i + 1] });
  return spans;
}
// The database has already selected at most four real runs per class/quarter.
// Omit offsets for a uniform mark; partial marks store only relative endpoints.
function markOffsets(spans: MediaTimeRange[] | undefined, lo: number, hi: number): number[] {
  if (!spans) return [];
  let first = 0,
    last = spans.length;
  while (first < last) {
    const mid = (first + last) >>> 1;
    if (spans[mid].toMs <= lo) first = mid + 1;
    else last = mid;
  }
  const out: number[] = [];
  for (let i = first; i < spans.length && spans[i].fromMs < hi; i++) {
    out.push(Math.max(lo, spans[i].fromMs) - lo, Math.min(hi, spans[i].toMs) - lo);
  }
  return out;
}
function unpack(cells: StoredQuarter[]): DirectoryQuarter[] {
  const result = Array<DirectoryQuarter>(4).fill(emptyQuarter);
  for (const [
    index,
    fromMs,
    toMs,
    coveredMs,
    flags,
    publicMs,
    privateMs,
    offlineMs,
    marks,
  ] of cells)
    result[index] = {
      fromMs,
      toMs,
      coveredMs,
      seen: !!(flags & 1),
      unread: !!(flags & 2),
      favorite: !!(flags & 4),
      ...(marks?.[0] && fromMs !== null ? { seenSpans: expand(marks[0], fromMs) } : {}),
      ...(marks?.[1] && fromMs !== null ? { unreadSpans: expand(marks[1], fromMs) } : {}),
      ...(marks?.[2] && fromMs !== null ? { favoriteSpans: expand(marks[2], fromMs) } : {}),
      publicMs,
      privateMs,
      offlineMs,
    };
  return result;
}
const keyOf = (subject: string, hour: number) => `${subject}/${hour}`;
const floorHour = (time: number) => Math.floor(time / HOUR) * HOUR;

export async function readDirectoryHours(
  db: SqlDatabase,
  ids: readonly string[],
  ranges: readonly MediaTimeRange[],
) {
  const subjects = await db
    .prepare(
      `SELECT id,unlocated AS "unlocatedCount" FROM subjects
    WHERE id IN (SELECT jsonb_array_elements_text(?::jsonb))`,
    )
    .all<{ id: string; unlocatedCount: number }>(JSON.stringify(ids));
  const revision =
    (await db.prepare('SELECT revision FROM counters WHERE id=1').get<{ revision: number }>())
      ?.revision ?? 0;
  const stored = await db
    .prepare(
      `WITH windows AS (
    SELECT DISTINCT x.hour FROM jsonb_to_recordset(?::jsonb) AS r("fromMs" bigint,"toMs" bigint)
    CROSS JOIN LATERAL generate_series(r."fromMs"/3600000*3600000,(r."toMs"-1)/3600000*3600000,3600000) x(hour)
  ) SELECT d.subject,d.hour,d.cells FROM jsonb_array_elements_text(?::jsonb) s(id)
    CROSS JOIN windows JOIN directory_hours d ON d.subject=s.id AND d.hour=windows.hour
    WHERE d.ready=3 ORDER BY d.subject,d.hour`,
    )
    .all<HourKey & { cells: StoredQuarter[] }>(JSON.stringify(ranges), JSON.stringify(ids));
  const hours = stored.map(({ subject, hour, cells }) => ({ subject, hour, cells: unpack(cells) }));
  const present = new Set(hours.map((row) => keyOf(row.subject, row.hour)));
  const pending: HourKey[] = [];
  for (const { id: subject } of subjects) {
    for (const range of ranges) {
      for (let hour = floorHour(range.fromMs); hour < range.toMs; hour += HOUR) {
        const key = keyOf(subject, hour);
        if (present.has(key)) continue;
        present.add(key);
        pending.push({ subject, hour });
      }
    }
  }
  stores.get(db)?.request(pending);
  return { subjects, revision, hours, pending };
}

export class DirectoryHours {
  private readonly queue = new Map<string, HourKey>();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private busy?: () => boolean;
  private scheduled = Infinity;
  constructor(
    private readonly db: SqlDatabase,
    private readonly coverage: ReturnType<typeof createCoverageReader>,
  ) {}
  async initialize(): Promise<void> {
    await this.db.transaction(() => initializeDirectoryHourSchema(this.db));
    stores.set(this.db, this);
  }
  start(busy: () => boolean): void {
    this.busy = busy;
    this.schedule(30000);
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
            else if (this.busy?.()) next = 10000;
            else if (await this.backfill()) next = 2000;
          })
          .catch((error: unknown) => {
            console.error('directory_hours_build_failed', error);
            next = 30000;
          })
          .finally(() => {
            this.running = undefined;
            this.schedule(this.queue.size ? Math.min(next, 100) : next);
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
  request(keys: HourKey[]): void {
    for (const k of keys) {
      const id = keyOf(k.subject, k.hour);
      if (this.queue.has(id)) continue;
      if (this.queue.size >= 4096) this.queue.delete(this.queue.keys().next().value!);
      this.queue.set(id, k);
    }
    if (keys.length) this.schedule(0);
  }
  async buildRequested(limit = GROUP): Promise<boolean> {
    const first = this.queue.values().next().value;
    if (!first) return false;
    let last = first.hour;
    while (
      last - first.hour < (limit - 1) * HOUR &&
      this.queue.has(keyOf(first.subject, last + HOUR))
    )
      last += HOUR;
    for (let hour = first.hour; hour <= last; hour += HOUR)
      this.queue.delete(keyOf(first.subject, hour));
    await this.build(first.subject, first.hour, last + HOUR);
    return true;
  }
  private async build(subject: string, from: number, to: number): Promise<void> {
    const { db } = this;
    const claimed = await db.transaction(async () => {
      await db
        .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text,864034))')
        .get(subject);
      return db
        .prepare(
          `INSERT INTO directory_hours AS d(subject,hour,ready)
        SELECT s.id,h,1 FROM subjects s CROSS JOIN generate_series(?::bigint,?::bigint-1,3600000) h WHERE s.id=?
        ON CONFLICT(subject,hour) DO UPDATE SET ready=1 WHERE d.ready<>3 RETURNING hour`,
        )
        .all<{ hour: number }>(from, to, subject);
    });
    if (!claimed.length) return;
    const rows = await db.postgres.transaction(
      async () => {
        if (!(await db.prepare('SELECT 1 FROM subjects WHERE id=?').get(subject))) return [];
        const n = ((to - from) / HOUR) * 4;
        const cov = await this.coverage({
          id: subject,
          from,
          to,
          buckets: n,
          directoryMarks: true,
        });
        const status = await readStatusHistory(db, subject, from, to, n, to);
        return claimed.map(({ hour }) => {
          const offset = ((hour - from) / HOUR) * 4;
          const cells: StoredQuarter[] = [];
          cov.buckets.slice(offset, offset + 4).forEach((b, i) => {
            const times = status.buckets[offset + i].durationsMs;
            const lo = b.mediaFromMs ?? b.fromMs,
              hi = b.mediaToMs ?? b.toMs;
            const occupied = b.coveredMs > 0;
            if (!occupied && !times.PUBLIC && !times.PRIVATE && !times.OFFLINE) return;
            const partial: MarkOffsets = [null, null, null];
            let flags = 0;
            if (occupied) {
              const classes = [cov.seenSpans, cov.unreadSpans, cov.favoriteSpans];
              for (let k = 0; k < classes.length; k++) {
                const offsets = markOffsets(classes[k], lo, hi);
                if (!offsets.length && !(k === 1 && !cov.unreadSpans)) continue;
                flags |= 1 << k;
                if (
                  offsets.length &&
                  !(offsets.length === 2 && offsets[0] === 0 && offsets[1] === hi - lo)
                )
                  partial[k] = offsets;
              }
            }
            const packed: StoredQuarter = [
              i,
              b.mediaFromMs ?? null,
              b.mediaToMs ?? null,
              b.coveredMs,
              flags,
              times.PUBLIC,
              times.PRIVATE,
              times.OFFLINE,
            ];
            if (partial.some(Boolean)) packed.push(partial);
            cells.push(packed);
          });
          return { hour, cells };
        });
      },
      { lane: 'background', readOnly: true, repeatableRead: true },
    );
    if (rows.length)
      await db
        .prepare(
          `UPDATE directory_hours d SET ready=3,cells=r.cells
      FROM jsonb_to_recordset(?::jsonb) r(hour bigint,cells jsonb)
      WHERE d.subject=? AND d.hour=r.hour AND d.ready=1`,
        )
        .run(JSON.stringify(rows), subject);
  }
  async backfill(): Promise<boolean> {
    const dirty = await this.db
      .prepare(
        `SELECT subject,hour FROM directory_hours
      WHERE ready=0 AND hour<? ORDER BY hour,subject LIMIT 1`,
      )
      .get<HourKey>(floorHour(Date.now()));
    if (dirty) {
      await this.build(dirty.subject, dirty.hour, dirty.hour + HOUR);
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
    const row = await this.db
      .prepare(
        `SELECT LEAST(
      (SELECT minute FROM coverage_minutes WHERE subject=$1 AND minute>=$2 ORDER BY minute LIMIT 1),
      (SELECT GREATEST(start,$2) FROM status_intervals WHERE subject=$1 AND "end">$2 ORDER BY "end",start LIMIT 1)
    ) AS at`,
      )
      .get<{ at: number | null }>(next.id, next.cursor);
    let cursor = -1;
    if (row?.at != null) {
      const from = floorHour(row.at);
      cursor = Math.min(from + GROUP * HOUR, Math.max(from + HOUR, floorHour(Date.now()) + HOUR));
      await this.build(next.id, from, cursor);
    }
    await this.db
      .prepare(
        `INSERT INTO directory_hour_progress(subject,next_hour) SELECT id,?::bigint FROM subjects WHERE id=?
      ON CONFLICT(subject) DO UPDATE SET next_hour=EXCLUDED.next_hour`,
      )
      .run(cursor, next.id);
    return true;
  }
}
