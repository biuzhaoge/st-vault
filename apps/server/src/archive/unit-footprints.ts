import type { MediaTimeRange } from '@st-vault/api-schema';
import type { SqlDatabase } from '../database/sql.js';

export interface FootprintWindow extends MediaTimeRange {
  subject: string;
  budget: number;
}

const overlapsWindow = `u.subject=w.subject AND u.deleted=0
  AND u.start>GREATEST(-1,w."fromMs"-86460000) AND u.start<w."toMs" AND u."end">w."fromMs"`;

// Before planning finishes, a covering range intent has a small, indexed set
// of possible survivors. Recheck every candidate against canonical visibility,
// including other commands. Once planning freezes membership, use the view
// directly: a later unlike may have left the materialized target unchanged.
const visibleUnits = `WITH covering AS MATERIALIZED (
    SELECT i.cutoff,i.payload::jsonb AS target FROM deletion_intents i
    JOIN media_deletions d ON d.id=i.job WHERE i.subject=w.subject
      AND d.state IN ('waiting','preparing') AND i.phase IN ('units','extras')
      AND i.from_ms<=w."fromMs" AND i.to_ms>=w."toMs" AND i.payload::jsonb->>'kind'='range'
    ORDER BY i.cutoff DESC LIMIT 1
  ), candidates AS (
    SELECT x.unit FROM covering c CROSS JOIN LATERAL (
      SELECT u.id AS unit FROM recording_units u WHERE ${overlapsWindow} AND u.created_revision>c.cutoff
      UNION ALL SELECT f.unit FROM unit_favorites f JOIN recording_units u ON u.id=f.unit
        WHERE c.target->>'mode'='unliked' AND ${overlapsWindow}
      UNION ALL SELECT x.unit FROM favorite_commands f JOIN selection_units x ON x.selection=f.selection
        WHERE c.target->>'mode'='unliked' AND f.subject=w.subject AND f.state='pending' AND f.liked=1
      UNION ALL SELECT jsonb_object_keys(c.target->'protectedFavorites')
      UNION ALL SELECT jsonb_array_elements_text(c.target#>'{patch,excludeUnitIds}')
    ) x
  ) SELECT u.start,u."end" FROM visible_recording_units u
    WHERE NOT EXISTS(SELECT 1 FROM covering) AND ${overlapsWindow}
  UNION ALL SELECT u.start,u."end" FROM candidates x CROSS JOIN LATERAL (
    SELECT u.start,u."end" FROM visible_recording_units u WHERE u.id=x.unit AND ${overlapsWindow} LIMIT 1
  ) u`;

/** Read indexed whole-unit time bounds, never all the fragments or images.
 * Sparse windows are exact. Dense windows keep a conservative envelope for
 * each occupied bin: a retained interval must never be reported deleted. */
export async function readUnitFootprints(
  db: SqlDatabase,
  windows: FootprintWindow[],
  kind: 'favorites' | 'visible',
): Promise<Map<string, (MediaTimeRange & { spans: MediaTimeRange[] })[]>> {
  const bySubject = new Map<string, (MediaTimeRange & { spans: MediaTimeRange[] })[]>();
  if (!windows.length) return bySubject;
  const source =
    kind === 'visible'
      ? visibleUnits
      : `SELECT u.start,u."end" FROM recording_units u JOIN effective_unit_favorites f ON f.unit=u.id
        WHERE ${overlapsWindow}`;
  const rows = await db
    .prepare(
      `SELECT w.subject,w."fromMs",w."toMs",p.lo,p.hi
      FROM jsonb_to_recordset($1::jsonb) AS w(subject text,"fromMs" bigint,"toMs" bigint,budget integer)
      LEFT JOIN LATERAL (
        WITH units AS (${source}), merged AS (
          SELECT unnest(range_agg(int8range(GREATEST(u.start,w."fromMs"),LEAST(u."end",w."toMs"),'[)'))) AS span
          FROM units u
        ), ranked AS (
          SELECT span,row_number() OVER(ORDER BY span) AS n,count(*) OVER() AS total FROM merged
        ) SELECT min(lower(span)) AS lo,max(upper(span)) AS hi FROM ranked
          GROUP BY CASE WHEN total<=w.budget THEN n ELSE
            (lower(span)-w."fromMs")*w.budget/(w."toMs"-w."fromMs") END
      ) p ON true
      WHERE EXISTS(SELECT 1 FROM unit_index WHERE id=1 AND ready=1)
      ORDER BY w.subject,w."fromMs",p.lo`,
    )
    .all<MediaTimeRange & { subject: string; lo: number | null; hi: number | null }>(
      JSON.stringify(windows),
    );
  for (const { subject, fromMs, toMs, lo, hi } of rows) {
    const ranges = bySubject.get(subject) ?? [];
    let range = ranges.at(-1);
    if (range?.fromMs !== fromMs) {
      range = { fromMs, toMs, spans: [] };
      ranges.push(range);
      bySubject.set(subject, ranges);
    }
    if (lo !== null && hi !== null) range.spans.push({ fromMs: lo, toMs: hi });
  }
  return bySubject;
}
