import type { PublicStatus, StatusHistoryResponse } from '@st-vault/api-schema';
import type { SqlDatabase } from '../database/sql.js';

const pageSize = 128;

export const firstStatusPageSql = `SELECT start,"end",status FROM status_intervals
  WHERE subject=? AND start>=(
    SELECT start FROM status_intervals WHERE subject=? AND "end">? ORDER BY "end",start LIMIT 1
  ) AND start<? ORDER BY start LIMIT ${pageSize}`;

interface StatusInterval {
  start: number;
  end: number;
  status: PublicStatus;
}

/** The first page establishes density and already includes the carry-in interval.
 * For a dense overview let PostgreSQL return at most three totals per remaining
 * cell, using the same transaction cancellation as other interactive reads. */
async function addDenseStatus(
  db: Pick<SqlDatabase, 'prepare'>,
  id: string,
  cursor: number,
  from: number,
  cutoff: number,
  width: number,
  buckets: StatusHistoryResponse['buckets'],
): Promise<void> {
  const totals = await db
    .prepare(
      `
    WITH bounds AS (SELECT ?::bigint AS origin,?::bigint AS width,?::bigint AS cutoff),
    spans AS (
      SELECT greatest(i.start,b.origin) AS lo,least(i."end",b.cutoff) AS hi,i.status,b.origin,b.width
      FROM status_intervals i CROSS JOIN bounds b
      WHERE i.subject=? AND i.start>? AND i.start<b.cutoff AND i.status<>'UNKNOWN'
    )
    SELECT cell::integer AS bucket,status,
      sum(least(hi,origin+(cell+1)*width)-greatest(lo,origin+cell*width))::bigint AS ms
    FROM spans CROSS JOIN LATERAL generate_series((lo-origin)/width,(hi-1-origin)/width) cell
    WHERE hi>lo GROUP BY cell,status
  `,
    )
    .all<{ bucket: number; status: Exclude<PublicStatus, 'UNKNOWN'>; ms: number }>(
      from,
      width,
      cutoff,
      id,
      cursor,
    );
  for (const row of totals) {
    const durations = buckets[row.bucket].durationsMs;
    durations[row.status] += row.ms;
    durations.UNKNOWN -= row.ms;
  }
}

/** The caller has checked the subject inside the same repeatable-read transaction. */
export async function readStatusHistory(
  db: Pick<SqlDatabase, 'prepare'>,
  subjectId: string,
  fromMs: number,
  toMs: number,
  count: number,
  observedThrough = Date.now(),
): Promise<StatusHistoryResponse> {
  const duration = toMs - fromMs;
  const buckets = Array.from({ length: count }, (_, index) => {
    const from = fromMs + Math.floor((duration * index) / count),
      to = fromMs + Math.floor((duration * (index + 1)) / count);
    return {
      fromMs: from,
      toMs: to,
      durationsMs: { PUBLIC: 0, PRIVATE: 0, OFFLINE: 0, UNKNOWN: to - from },
    };
  });
  const before = Math.min(toMs, observedThrough);
  const nextPage = db.prepare(
    `SELECT start,"end",status FROM status_intervals
     WHERE subject=? AND start>? AND start<? ORDER BY start LIMIT ${pageSize}`,
  );
  // The end index finds a carry-in interval that started before the window.
  let rows = await db
    .prepare(firstStatusPageSql)
    .all<StatusInterval>(subjectId, subjectId, fromMs, before);
  for (;;) {
    for (const row of rows) {
      if (row.status === 'UNKNOWN') continue;
      const start = Math.max(fromMs, row.start),
        end = Math.min(before, row.end);
      if (end <= start) continue;
      let index = Math.max(
        0,
        Math.min(count - 1, Math.floor(((start - fromMs) * count) / duration)),
      );
      while (index < count && buckets[index].fromMs < end) {
        const bucket = buckets[index++];
        const overlap = Math.max(0, Math.min(end, bucket.toMs) - Math.max(start, bucket.fromMs));
        bucket.durationsMs[row.status] += overlap;
        bucket.durationsMs.UNKNOWN -= overlap;
      }
    }
    if (rows.length < pageSize) break;
    const cursor = rows[pageSize - 1].start;
    const width = duration / count;
    if (width >= 600000 && Number.isInteger(width)) {
      await addDenseStatus(db, subjectId, cursor, fromMs, before, width, buckets);
      break;
    }
    rows = await nextPage.all<StatusInterval>(subjectId, cursor, before);
  }
  return { subjectId, fromMs, toMs, buckets };
}
