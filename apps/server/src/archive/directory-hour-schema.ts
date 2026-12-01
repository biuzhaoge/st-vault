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
      IF to_regtype('directory_tile_record') IS NULL THEN
        CREATE TYPE directory_tile_record AS (subject text,step integer,start bigint,ready smallint,cells jsonb);
      END IF;
    END $$;
    CREATE UNLOGGED TABLE IF NOT EXISTS ${cache}_hours OF directory_hour_record(
      PRIMARY KEY(subject,hour),ready WITH OPTIONS NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS ${db.schema}_dirty ON ${cache}_hours(hour,subject) WHERE ready=0;
    CREATE UNLOGGED TABLE IF NOT EXISTS ${cache}_progress OF directory_progress_record(
      PRIMARY KEY(subject),next_hour WITH OPTIONS NOT NULL);
    CREATE OR REPLACE VIEW directory_hours AS SELECT * FROM ${cache}_hours;
    CREATE OR REPLACE VIEW directory_hour_progress AS SELECT * FROM ${cache}_progress;
    CREATE UNLOGGED TABLE IF NOT EXISTS ${cache}_tiles OF directory_tile_record(
      PRIMARY KEY(subject,step,start),ready WITH OPTIONS NOT NULL DEFAULT 0);
    CREATE OR REPLACE VIEW directory_tiles AS SELECT * FROM ${cache}_tiles;
    CREATE INDEX IF NOT EXISTS ${db.schema}_legacy ON ${cache}_hours(hour,subject) WHERE ready IN (3,6);
    CREATE INDEX IF NOT EXISTS ${db.schema}_work ON ${cache}_hours(subject,hour DESC) WHERE ready IN (0,1,8,9);
    DO $$ BEGIN
      -- A rolled-back 0.3.4 binary can replace the source triggers. Rebuild
      -- the derived projection when returning, retaining its compatible hours.
      IF EXISTS(SELECT 1 FROM pg_proc WHERE oid=to_regprocedure('directory_changed()')
        AND position('directory_touch' in prosrc)=0) THEN
        TRUNCATE ${cache}_tiles;
        DELETE FROM directory_hours WHERE ready IN (7,8,9);
        UPDATE directory_hours SET ready=6,cells=CASE WHEN ready=2 THEN NULL ELSE cells END WHERE ready IN (0,1,2);
        DELETE FROM directory_hour_progress;
      END IF;
    END $$;
    CREATE OR REPLACE FUNCTION directory_touch(s text,lo bigint,hi bigint,soft boolean,source boolean)
    RETURNS void LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE w integer; first bigint; last bigint;
    BEGIN
      IF s IS NULL OR lo IS NULL OR hi IS NULL OR hi<=lo THEN RETURN; END IF;
      lo:=GREATEST(0,lo);
      PERFORM pg_advisory_xact_lock(hashtextextended(s,864034));
      -- The common recording path appends many fragments to the same open
      -- quarter. After the first marker, avoid four conflicting INSERTs (and
      -- their row locks) until the worker starts a new publication.
      IF lo/900000=(hi-1)/900000 AND EXISTS(SELECT 1 FROM directory_hours h
          WHERE h.subject=s AND h.hour=lo/3600000*3600000 AND h.ready IN (0,8))
        AND NOT EXISTS(SELECT 1 FROM (VALUES (900000),(3600000),(7200000)) widths(width)
          WHERE NOT EXISTS(SELECT 1 FROM directory_tiles t WHERE t.subject=s AND t.step=width
            AND t.start=lo/width*width AND (t.ready=0 OR (soft AND t.ready=3)))) THEN RETURN; END IF;
      FOREACH w IN ARRAY ARRAY[900000,3600000,7200000] LOOP
        first:=lo/w*w; last:=(hi-1)/w*w;
        IF hi-lo<=172800000 THEN
          INSERT INTO directory_tiles AS t(subject,step,start,ready)
            SELECT s,w,tick,0 FROM generate_series(first,last,w) tick
            ON CONFLICT(subject,step,start) DO UPDATE SET ready=CASE WHEN soft AND t.ready IN (2,3) THEN 3 ELSE 0 END
            WHERE t.ready=2 OR (NOT soft AND t.ready=3);
        ELSE
          UPDATE directory_tiles t SET ready=CASE WHEN soft AND t.ready IN (2,3) THEN 3 ELSE 0 END
            WHERE t.subject=s AND t.step=w AND t.start BETWEEN first AND last
              AND (t.ready=2 OR (NOT soft AND t.ready=3));
        END IF;
      END LOOP;
      first:=lo/3600000*3600000; last:=(hi-1)/3600000*3600000;
      IF hi-lo<=172800000 THEN
        INSERT INTO directory_hours AS h(subject,hour,ready)
          SELECT s,tick,CASE WHEN EXISTS(SELECT 1 FROM directory_hour_progress p WHERE p.subject=s AND (p.next_hour=-1 OR tick+3600000<=p.next_hour)) THEN 8 ELSE 0 END FROM generate_series(first,last,3600000) tick
          ON CONFLICT(subject,hour) DO UPDATE SET ready=CASE WHEN h.ready IN (7,8,9) THEN 8 ELSE 0 END
          WHERE h.ready NOT IN (0,8);
      ELSE
        UPDATE directory_hours SET ready=CASE WHEN NOT source AND ready IN (7,8,9) THEN 8 ELSE 6 END,cells=NULL
          WHERE subject=s AND hour BETWEEN first AND last;
        IF source THEN
          INSERT INTO directory_hour_progress AS p(subject,next_hour) VALUES(s,first)
            ON CONFLICT(subject) DO UPDATE SET next_hour=CASE WHEN p.next_hour=-1 THEN first ELSE LEAST(p.next_hour,first) END;
        END IF;
      END IF;
    END $$;
    CREATE OR REPLACE FUNCTION directory_changed() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE s text; lo bigint; hi bigint; unit_id text; span int8range; job_id text; sel text; target jsonb;
      soft boolean:=false; source boolean:=false;
    BEGIN
      IF TG_TABLE_NAME='subjects' THEN
        IF TG_OP='INSERT' THEN
          INSERT INTO directory_hour_progress VALUES(NEW.id,-1) ON CONFLICT DO NOTHING;
        ELSE
          PERFORM pg_advisory_xact_lock(hashtextextended(OLD.id,864034));
          DELETE FROM directory_tiles WHERE subject=OLD.id;
          DELETE FROM directory_hours WHERE subject=OLD.id;
          DELETE FROM directory_hour_progress WHERE subject=OLD.id;
        END IF;
        RETURN NULL;
      ELSIF TG_TABLE_NAME='coverage_minutes' THEN
        s:=COALESCE(NEW.subject,OLD.subject); lo:=COALESCE(NEW.minute,OLD.minute); hi:=lo+60000;
        soft:=TG_OP='INSERT' OR (TG_OP='UPDATE' AND NEW.covered_ms>OLD.covered_ms); source:=TG_OP<>'DELETE';
      ELSIF TG_TABLE_NAME='status_intervals' THEN
        s:=COALESCE(NEW.subject,OLD.subject);
        lo:=LEAST(NEW.start,OLD.start); hi:=GREATEST(NEW."end",OLD."end"); source:=TG_OP<>'DELETE';
        soft:=TG_OP='INSERT';
        IF TG_OP='UPDATE' AND NEW.start=OLD.start AND NEW.status=OLD.status THEN
          lo:=LEAST(NEW."end",OLD."end");soft:=NEW."end">OLD."end";
        END IF;
      ELSIF TG_TABLE_NAME IN ('unit_seen_ranges','unit_favorites') THEN
        unit_id:=COALESCE(NEW.unit,OLD.unit);
        SELECT subject,start,"end" INTO s,lo,hi FROM recording_units WHERE id=unit_id;
      ELSIF TG_TABLE_NAME='recording_units' THEN
        s:=COALESCE(NEW.subject,OLD.subject);
        lo:=LEAST(NEW.start,OLD.start); hi:=GREATEST(NEW."end",OLD."end");
        soft:=TG_OP='INSERT';
      ELSIF TG_TABLE_NAME='favorite_commands' THEN
        IF TG_OP='DELETE' AND OLD.state<>'pending' THEN RETURN NULL; END IF;
        sel:=COALESCE(NEW.selection,OLD.selection); s:=COALESCE(NEW.subject,OLD.subject);
      ELSIF TG_TABLE_NAME='deletion_intents' THEN
        s:=NEW.subject; target:=NEW.payload::jsonb;
        lo:=NEW.from_ms;hi:=NEW.to_ms;
      ELSIF TG_TABLE_NAME='media_deletions' THEN
        IF TG_OP='UPDATE' AND (NEW.state IN ('waiting','preparing','queued','running','retry'))=
          (OLD.state IN ('waiting','preparing','queued','running','retry')) THEN RETURN NULL; END IF;
        s:=COALESCE(NEW.subject,OLD.subject); job_id:=COALESCE(NEW.id,OLD.id);
        SELECT payload::jsonb,from_ms,to_ms INTO target,lo,hi FROM deletion_intents WHERE job=job_id;
        IF target IS NOT NULL THEN
          IF TG_OP<>'UPDATE' OR NEW.state<>'failed' THEN RETURN NULL; END IF;
        ELSE lo:=COALESCE(NEW.from_ms,OLD.from_ms); hi:=COALESCE(NEW.to_ms,OLD.to_ms); END IF;
      END IF;
      IF target IS NOT NULL THEN
        IF target->>'kind'='range' THEN
          SELECT LEAST(lo,(SELECT min(u.start) FROM recording_units u WHERE u.subject=s
            AND u.start>=GREATEST(0,lo-86460000) AND u.start<lo AND u."end">lo)),
            GREATEST(hi,(SELECT max(u."end") FROM recording_units u WHERE u.subject=s
            AND u.start>=GREATEST(0,hi-86460000) AND u.start<hi AND u."end">hi)) INTO lo,hi; -- edge units

          PERFORM directory_touch(s,lo,hi,false,false);
        END IF;
        sel:=COALESCE(target->>'selectionId',target->>'baseSelectionId');
        FOR span IN SELECT unnest(range_agg(int8range(u.start,u."end",'[)'))) FROM recording_units u
          WHERE u.id IN(SELECT jsonb_array_elements_text(COALESCE(target->'unitIds','[]'::jsonb))
            UNION ALL SELECT jsonb_array_elements_text(COALESCE(target#>'{patch,includeUnitIds}','[]'::jsonb))) LOOP
          PERFORM directory_touch(s,lower(span),upper(span),false,false);
        END LOOP;
        lo:=NULL; hi:=NULL;
      END IF;
      IF sel IS NOT NULL THEN
        FOR span IN SELECT unnest(range_agg(int8range(u.start,u."end",'[)'))) FROM selection_units x
          JOIN recording_units u ON u.id=x.unit WHERE x.selection=sel LOOP
          PERFORM directory_touch(s,lower(span),upper(span),false,false);
        END LOOP;
      END IF;
      PERFORM directory_touch(s,lo,hi,soft,source);
      RETURN NULL;
    END $$;`);
  for (const [table, event] of [
    ['coverage_minutes', 'INSERT OR DELETE OR UPDATE OF covered_ms,spans'],
    ['status_intervals', 'INSERT OR DELETE OR UPDATE OF start,"end",status'],
    ['unit_seen_ranges', 'INSERT OR DELETE OR UPDATE OF seen_to'],
    ['unit_favorites', 'INSERT OR DELETE'],
    ['recording_units', 'INSERT OR DELETE OR UPDATE OF deleted'],
    ['favorite_commands', 'INSERT OR DELETE'],
    ['deletion_intents', 'INSERT'],
    ['media_deletions', 'INSERT OR DELETE OR UPDATE OF state'],
    ['subjects', 'INSERT OR DELETE'],
  ])
    await db.exec(
      `CREATE OR REPLACE TRIGGER directory_changes AFTER ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION directory_changed()`,
    );
  await db.exec(
    'UPDATE directory_hours SET ready=CASE WHEN ready=9 THEN 8 WHEN ready=2 THEN 6 ELSE 0 END,cells=CASE WHEN ready=2 THEN NULL ELSE cells END WHERE ready IN (1,2,9)',
  );
}
