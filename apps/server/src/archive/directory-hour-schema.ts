import type { SqlDatabase } from '../database/sql.js';

// Even older versions enumerate all physical tables in the catalog schema for
// portable checkpoints. Keep the two rebuildable tables outside it. Their row
// types belong to the catalog, so dropping the catalog drops both tables too.
export async function initializeDirectoryHourSchema(db: SqlDatabase): Promise<void> {
  const cache = 'stv_directory_cache.' + db.schema;
  await db.exec(`DO $$ BEGIN
      IF to_regnamespace('stv_directory_cache') IS NULL THEN
        PERFORM pg_advisory_xact_lock(864034,1);
        CREATE SCHEMA IF NOT EXISTS stv_directory_cache;
      END IF;
      IF to_regtype('directory_hour_record') IS NULL THEN
        CREATE TYPE directory_hour_record AS (subject text,hour bigint,ready smallint,cells jsonb);
        CREATE TYPE directory_progress_record AS (subject text,next_hour bigint);
      END IF;
    END $$;
    CREATE UNLOGGED TABLE IF NOT EXISTS ${cache}_hours OF directory_hour_record(
      PRIMARY KEY(subject,hour),ready WITH OPTIONS NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS ${db.schema}_dirty ON ${cache}_hours(hour,subject) WHERE ready=0;
    CREATE UNLOGGED TABLE IF NOT EXISTS ${cache}_progress OF directory_progress_record(
      PRIMARY KEY(subject),next_hour WITH OPTIONS NOT NULL);
    CREATE OR REPLACE VIEW directory_hours AS SELECT * FROM ${cache}_hours;
    CREATE OR REPLACE VIEW directory_hour_progress AS SELECT * FROM ${cache}_progress;
    CREATE OR REPLACE FUNCTION directory_dirty(s text,lo bigint,hi bigint) RETURNS void
    LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    BEGIN
      -- Only claim and invalidate take this lock. The expensive aggregation
      -- runs in a separate read-only snapshot and never blocks recording.
      PERFORM pg_advisory_xact_lock(hashtextextended(s,864034));
      UPDATE directory_hours SET ready=0 WHERE subject=s AND ready<>0
        AND hour>=COALESCE(lo/3600000*3600000,0) AND (hi IS NULL OR hour<hi);
    END $$;
    CREATE OR REPLACE FUNCTION directory_changed() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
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
  // 1 is an interrupted claim; 2 was the boolean-only projection. Both
  // must be rebuilt before the directory presents the precise personal marks.
  await db.exec('UPDATE directory_hours SET ready=0 WHERE ready IN (1,2)');
}
