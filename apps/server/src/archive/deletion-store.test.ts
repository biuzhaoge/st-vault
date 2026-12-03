import { openTestDatabase, planNodes } from './postgres.test-support.js';
import { startTestPostgres } from '../database/postgres.test-support.js';
import type { TestPostgresServer } from '../database/postgres.test-support.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { initializeCatalogSchema } from '../database/catalog-schema.js';
import { DeletionStore, pendingDeletionSql } from './deletion-store.js';

let postgres: TestPostgresServer;
beforeAll(async () => {
  postgres = await startTestPostgres();
});
afterAll(async () => {
  await postgres.close();
});

it('checks confirmed jobs and residual footage for only the requested subject in one query', async () => {
  const db = await openTestDatabase();
  try {
    await initializeCatalogSchema(db, 0);
    await db.exec(`
      INSERT INTO subjects(id,provider_id,handle) SELECT 'stripchat:'||id,id,'test'||id FROM generate_series(1,7) AS ids(id);
      INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision,deleted)
        SELECT id,subject,0,100,0,0,0,deleted FROM (VALUES
          ('visible','stripchat:1',0),('removed','stripchat:1',1),('residual','stripchat:6',1)) r(id,subject,deleted);
      INSERT INTO segments(id,subject,epoch,sequence,media,start,"end",json,deleted)
        SELECT id,subject,'e',id,'m',0,100,'{}',CASE WHEN id='removed' THEN 1 ELSE 0 END FROM recording_units;
      INSERT INTO unit_segments VALUES ('visible','visible'),('removed','removed'),('residual','residual');
    `);
    await db.exec(`
      INSERT INTO media_deletions(id,subject,state,total,created,updated) VALUES
        ('planned','stripchat:1','planned',0,0,0),('completed','stripchat:1','completed',0,0,0),
        ('discarding','stripchat:1','discarding',0,0,0),('failed','stripchat:1','failed',0,0,0),
        ('preparing','stripchat:2','preparing',0,0,0),('queued','stripchat:3','queued',0,0,0),
        ('running','stripchat:4','running',0,0,0),('retry','stripchat:5','retry',0,0,0),
        ('waiting','stripchat:7','waiting',0,0,0);
    `);
    const statements = vi.spyOn(db.postgres, 'execute');
    const expectPending = async (subject: string, expected: boolean): Promise<void> => {
      statements.mockClear();
      expect(
        await db.prepare(`SELECT ${pendingDeletionSql} AS pending`).get(subject, 0, 100),
        subject,
      ).toEqual({ pending: expected });
      expect(statements, subject).toHaveBeenCalledTimes(1);
    };
    await expectPending('stripchat:1', false);
    for (const id of [2, 3, 4, 5, 6, 7]) await expectPending(`stripchat:${id}`, true);
    await db.exec(
      "UPDATE media_deletions SET from_ms=200,to_ms=300 WHERE id IN ('queued','preparing')",
    );
    await expectPending('stripchat:3', false);
    await expectPending('stripchat:2', true);
    await db.exec(`INSERT INTO deletion_intents(job,subject,payload,cutoff,personal,phase,from_ms,to_ms)
      VALUES('preparing','stripchat:2','{"kind":"range","mode":"unliked"}',7,0,'units',200,300);`);
    await expectPending('stripchat:2', false);
    await db.exec(`INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision)
      VALUES('later','stripchat:2',50,250,50,50,8);`);
    await expectPending('stripchat:2', false);
    await db.exec(`INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision)
      VALUES('crossing','stripchat:2',75,250,75,75,7);`);
    await expectPending('stripchat:2', true);
    await db.exec(
      `INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision)
        VALUES('edge','stripchat:3',0,100,0,0,0); INSERT INTO deletion_units VALUES('queued','edge')`,
    );
    await expectPending('stripchat:3', true);
    await db.exec('UPDATE segments SET start=100,"end"=200 WHERE id=\'residual\'');
    await expectPending('stripchat:6', false);
    await db.exec("UPDATE segments SET deleted=1 WHERE id='residual'");
    await expectPending('stripchat:6', false);
  } finally {
    await db.close();
  }
});

it('checks residual footage without walking reclaimed recording history', async () => {
  const db = await openTestDatabase();
  try {
    await initializeCatalogSchema(db, 0);
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('stripchat:1',1,'test');
      INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision,deleted)
        SELECT 'u'||n,'stripchat:1',n*60000,n*60000+1000,n*60000,n*60000,n,(n<=2000)::int
        FROM generate_series(1,6000) n;
      INSERT INTO segments(id,subject,epoch,sequence,media,start,"end",json,deleted)
        SELECT id,subject,'e',id,'m',start,"end",'{}',deleted FROM recording_units;
      INSERT INTO unit_segments SELECT id,id FROM recording_units;
      ANALYZE recording_units; ANALYZE unit_segments; ANALYZE segments;`);
    const sql = `SELECT ${pendingDeletionSql} AS pending`;
    const args = ['stripchat:1', 300000000, 330000000];
    const rows = await db.prepare('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql).all(...args);
    const [{ Plan: plan }] = rows[0]['QUERY PLAN'] as [{ Plan: Record<string, number> }];
    expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(180);
    expect(await db.prepare(sql).get(...args)).toEqual({ pending: false });
  } finally {
    await db.close();
  }
});

it('freezes more than 4096 files in bounded pages and accepts without materializing IDs', async () => {
  const db = await openTestDatabase();
  try {
    await db.exec(
      '\n    CREATE TABLE subjects(id TEXT PRIMARY KEY);\n    CREATE TABLE segments(id TEXT PRIMARY KEY,subject TEXT,start DOUBLE PRECISION,"end" DOUBLE PRECISION,deleted BIGINT,created_revision BIGINT,media TEXT);\n    CREATE INDEX segment_window ON segments(subject,deleted,start,id,"end",created_revision);\n    CREATE INDEX segment_unit_append ON segments(subject,created_revision,id);\n    CREATE TABLE objects(id TEXT PRIMARY KEY,bytes BIGINT);\n    CREATE TABLE recording_units(id TEXT PRIMARY KEY,subject TEXT,start BIGINT,"end" BIGINT,closed BIGINT DEFAULT 0,deleted BIGINT DEFAULT 0);\n    CREATE TABLE unit_segments(segment TEXT PRIMARY KEY REFERENCES segments(id),unit TEXT REFERENCES recording_units(id));\n    CREATE INDEX unit_members ON unit_segments(unit,segment);\n    CREATE TABLE unit_favorites(unit TEXT PRIMARY KEY REFERENCES recording_units(id),created BIGINT);\n    CREATE VIEW effective_unit_favorites AS SELECT * FROM unit_favorites;\n    INSERT INTO subjects VALUES(\'stripchat:1\'); INSERT INTO objects VALUES(\'media\',10);',
    );
    const insert = db.prepare('INSERT INTO segments VALUES(?,?,?,?,0,?,?)');
    await db.transaction(async () => {
      // Seed the same 10,000 facts in one statement: this test exercises bounded
      // deletion plans, not serial client/server insertion round trips.
      await db.exec(`INSERT INTO segments
      SELECT lpad(i::text,8,'0'),'stripchat:1',i*1000,i*1000+1000,0,i+1,'media'
      FROM generate_series(0,9999) AS n(i);`);
      await db.exec(`INSERT INTO recording_units VALUES('selected','stripchat:1',0,10000000,0,0);
    INSERT INTO unit_segments SELECT id,'selected' FROM segments;`);
    });
    const store = new DeletionStore(db, () => Promise.resolve(0));
    await store.initialize();
    const id = await store.begin('stripchat:1', [{ fromMs: 0, toMs: 10000000 }], 10000);
    let pages = 0;
    while (await store.build(id)) pages++;
    expect(pages).toBeGreaterThan(70);
    const plan = await store.plan(id);
    expect(plan.total).toBe(10000);
    expect(plan).not.toHaveProperty('segmentIds');
    expect(await db.prepare('SELECT count(*) n FROM visible_segments').get()).toMatchObject({
      n: 10000,
    });
    await insert.run('later', 'stripchat:1', 1000, 2000, 10001, 'media');
    // An independent successor must not be captured by a frozen unit selection,
    // even when its timestamp overlaps an earlier recording.
    await db.exec(`INSERT INTO recording_units VALUES('successor','stripchat:1',1000,2000,0,0);
      INSERT INTO unit_segments VALUES('later','successor');`);
    await db.exec('ANALYZE segments');
    const queryPlan = planNodes(
      await db
        .prepare(
          'EXPLAIN (FORMAT JSON) SELECT id FROM segments  WHERE subject=? AND created_revision>?',
        )
        .all('stripchat:1', 10000),
    );
    expect(queryPlan.some((node) => node['Index Name'] === 'segment_unit_append')).toBe(true);
    expect(
      queryPlan.some(
        (node) => node['Relation Name'] === 'segments' && node['Node Type'] === 'Seq Scan',
      ),
    ).toBe(false);
    expect((await store.accept('stripchat:1', id, 0))!.state).toBe('queued');
    expect((await store.accept('stripchat:1', id, 0))!.id).toBe(id);
    expect(await db.prepare('SELECT count(*) n FROM visible_segments').get()).toMatchObject({
      n: 1,
    });
    const batch = (await store.next())!;
    expect(batch.segmentIds).toHaveLength(128);
    await db
      .prepare(
        `UPDATE segments SET deleted=1 WHERE id IN (${batch.segmentIds.map(() => '?').join(',')})`,
      )
      .run(...batch.segmentIds);
    const checkpoint = vi.spyOn(db, 'prepare');
    try {
      expect(await store.advance(id, 128, 0)).toMatchObject({ processed: 128, state: 'running' });
      expect(checkpoint).toHaveBeenCalledTimes(1);
    } finally {
      checkpoint.mockRestore();
    }
    expect(
      await db.prepare('SELECT min(ordinal) AS next FROM deletion_items WHERE job=?').get(id),
    ).toEqual({ next: 129 });
    expect((await store.next())!.segmentIds).toHaveLength(128);
    const second = await store.begin('stripchat:1', [{ fromMs: 0, toMs: 10000000 }], 10001);
    while (await store.build(second)) {
      /* Bounded fixture plan. */
    }
    await db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<63)
      INSERT INTO media_deletions(id,subject,state,total,created,updated)
      SELECT 'queued-'||i,'stripchat:1','queued',0,0,0 FROM n;`);
    const accepted = await store.accept('stripchat:1', second, 0);
    expect(accepted).toMatchObject({ state: 'waiting' });
    expect(await store.accept('stripchat:1', second, 0)).toEqual(accepted);
    expect(
      await db.prepare('SELECT count(*) n FROM visible_segments WHERE deleted=0').get(),
    ).toEqual({ n: 0 });
    await db
      .prepare(
        `INSERT INTO media_deletions(id,subject,state,total,created,updated)
        SELECT 'waiting-'||i,'stripchat:1','waiting',0,0,?::bigint+i FROM generate_series(1,22) AS n(i)`,
      )
      .run(accepted!.updatedAtMs);
    const inventory = await store.list();
    expect(inventory.waiting).toBe(23);
    expect(inventory.jobs.filter(({ state }) => state === 'waiting')).toHaveLength(20);
    expect(
      inventory.jobs.filter(({ state }) => state === 'queued' || state === 'running'),
    ).toHaveLength(64);
    await store.advance('queued-1', 0, 0);
    expect(await store.get(second)).toMatchObject({ state: 'queued' });
    expect((await store.list()).waiting).toBe(22);
    await store.advance('queued-2', 0, 0);
    expect(await store.get('waiting-1')).toMatchObject({ state: 'preparing' });
    expect(await store.get('waiting-2')).toMatchObject({ state: 'waiting' });
  } finally {
    await db.close();
  }
});
