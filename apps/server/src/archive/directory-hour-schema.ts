import type { SqlDatabase } from '../database/sql.js';

// Derived rows are deliberately outside portable checkpoints. Replaying source
// mutations invalidates them through the same triggers as a live write.
export async function initializeDirectoryHourSchema(db: SqlDatabase): Promise<void> {
  await db.exec(`CREATE UNLOGGED TABLE IF NOT EXISTS directory_hours(
    subject text NOT NULL,hour bigint NOT NULL,ready smallint NOT NULL DEFAULT 0,
    cells jsonb,PRIMARY KEY(subject,hour));
    CREATE INDEX IF NOT EXISTS directory_hour_dirty ON directory_hours(hour,subject) WHERE ready=0;
    CREATE UNLOGGED TABLE IF NOT EXISTS directory_hour_progress(
      subject text PRIMARY KEY,next_hour bigint NOT NULL);
    CREATE OR REPLACE FUNCTION directory_dirty(s text,lo bigint,hi bigint) RETURNS void
    LANGUAGE plpgsql AS $$
    BEGIN
      -- Only claim and invalidate take this lock. The expensive aggregation
      -- runs in a separate read-only snapshot and never blocks recording.
      PERFORM pg_advisory_xact_lock(hashtextextended(s,864034));
      UPDATE directory_hours SET ready=0 WHERE subject=s AND ready<>0
        AND hour>=COALESCE(lo/3600000*3600000,0) AND (hi IS NULL OR hour<hi);
    END $$;
    CREATE OR REPLACE FUNCTION directory_changed() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE s text; lo bigint; hi bigint; unit_id text;
    BEGIN
      IF TG_TABLE_NAME='coverage_minutes' THEN
        s:=COALESCE(NEW.subject,OLD.subject); lo:=COALESCE(NEW.minute,OLD.minute); hi:=lo+60000;
      ELSIF TG_TABLE_NAME='status_intervals' THEN
        s:=COALESCE(NEW.subject,OLD.subject);
        lo:=LEAST(NEW.start,OLD.start); hi:=GREATEST(NEW."end",OLD."end");
        IF TG_OP='UPDATE' AND NEW.start=OLD.start AND NEW.status=OLD.status THEN
          lo:=LEAST(NEW."end",OLD."end");
        END IF;
      ELSIF TG_TABLE_NAME IN ('unit_seen_ranges','unit_favorites') THEN
        unit_id:=COALESCE(NEW.unit,OLD.unit);
        SELECT subject,start,"end" INTO s,lo,hi FROM recording_units WHERE id=unit_id;
      ELSIF TG_TABLE_NAME='recording_units' THEN
        s:=COALESCE(NEW.subject,OLD.subject);
        lo:=LEAST(NEW.start,OLD.start); hi:=GREATEST(NEW."end",OLD."end");
      ELSIF TG_TABLE_NAME='subjects' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(OLD.id,864034));
        DELETE FROM directory_hours WHERE subject=OLD.id;
        DELETE FROM directory_hour_progress WHERE subject=OLD.id;
        RETURN NULL;
      ELSE
        -- An accepted favorite/deletion can span disjoint ranges. These rare
        -- operations invalidate the subject once on acceptance/state change.
        s:=COALESCE(NEW.subject,OLD.subject);
      END IF;
      IF s IS NOT NULL AND (hi IS NULL OR hi>lo) THEN
        PERFORM directory_dirty(s,lo,hi);
        -- A new source hour after the historical cursor completed must still
        -- enter the idle queue. Repeated segment appends only dirty existing rows.
        IF (TG_TABLE_NAME='coverage_minutes' AND TG_OP='INSERT')
          OR (TG_TABLE_NAME='status_intervals' AND TG_OP<>'DELETE' AND hi>lo) THEN
          INSERT INTO directory_hours(subject,hour) VALUES(s,(hi-1)/3600000*3600000)
            ON CONFLICT DO NOTHING;
        END IF;
      END IF;
      RETURN NULL;
    END $$;`);
  for (const [table, event] of [
    ['coverage_minutes', 'INSERT OR DELETE OR UPDATE OF covered_ms,spans'],
    ['status_intervals', 'INSERT OR DELETE OR UPDATE OF start,"end",status'],
    ['unit_seen_ranges', 'INSERT OR DELETE OR UPDATE OF seen_to'],
    ['unit_favorites', 'INSERT OR DELETE'],
    ['recording_units', 'INSERT OR DELETE OR UPDATE OF deleted'],
    ['favorite_commands', 'INSERT OR DELETE'],
    ['media_deletions', 'INSERT OR DELETE OR UPDATE OF state'],
    ['subjects', 'DELETE'],
  ]) {
    await db.exec(`CREATE OR REPLACE TRIGGER directory_changes AFTER ${event} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION directory_changed()`);
  }
  // A process can exit between the short claim and publish transactions.
  await db.exec('UPDATE directory_hours SET ready=0 WHERE ready=1');
}
