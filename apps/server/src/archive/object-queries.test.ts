import { openTestDatabase, planNodes } from './postgres.test-support.js';
import { startTestPostgres } from '../database/postgres.test-support.js';
import type { TestPostgresServer } from '../database/postgres.test-support.js';
import { beforeAll, afterAll } from 'vitest';
import { expect, it } from 'vitest';
import { hasMediaSql, liveObjectsSql, liveObjectsIndexSql } from './object-queries.js';
import { initializeCatalogSchema } from '../database/catalog-schema.js';
import { acceptedCleanupSql } from './unfollowed-subjects.js';

let postgres: TestPostgresServer;
beforeAll(async () => {
  postgres = await startTestPostgres();
});
afterAll(async () => {
  await postgres.close();
});

it('keeps cleanup eligibility reads bounded after a large archive has been reclaimed', async () => {
  const db = await openTestDatabase();
  try {
    await initializeCatalogSchema(db, 0);
    await db.exec(`INSERT INTO subjects(id,provider_id,handle)
      SELECT 's'||n,n,'user'||n FROM generate_series(1,80)n;
      INSERT INTO account_subjects SELECT id,(provider_id>4)::int FROM subjects;
      INSERT INTO settings SELECT 'archive.unfollowed.'||id,'1' FROM subjects WHERE provider_id<=4;
      INSERT INTO settings SELECT 'archive.verified-unfollow.'||id,'accepted' FROM subjects WHERE provider_id<=4;
      INSERT INTO objects(id,subject,filename,bytes,hash,kind,deleted,gc_done)
      SELECT 'o'||n,'s1','',1,'h'||n,'fragment',1,1 FROM generate_series(1,20000)n;
      INSERT INTO objects(id,subject,filename,bytes,hash,kind,deleted,gc_done)
      SELECT 'v'||n,'s'||(5+n%76),'',1,'h'||n,'fragment',0,0 FROM generate_series(1,20000)n;
      INSERT INTO objects(id,subject,filename,bytes,hash,kind,deleted,gc_done) VALUES
        ('live','s2','',1,'h','fragment',0,0),('gc','s3','',1,'h','init',1,0);
      INSERT INTO segments(id,subject,epoch,sequence,media,deleted,json)
      VALUES('seg','s4','e','1','live',0,'{}');
      INSERT INTO segments(id,subject,epoch,sequence,media,deleted,json)
      SELECT id,subject,'e',id,id,deleted,'{}' FROM objects WHERE id LIKE 'o%' OR id LIKE 'v%';
      ANALYZE subjects; ANALYZE account_subjects; ANALYZE settings; ANALYZE objects; ANALYZE segments`);
    expect(await db.prepare(acceptedCleanupSql).all(0, 32)).toEqual([{ id: 's1', providerId: 1 }]);
    const mediaBlocks = async () => {
      const rows = await db
        .prepare('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + acceptedCleanupSql)
        .all(0, 32);
      return planNodes(rows).reduce((total, node) => {
        if (!['objects', 'segments'].includes(node['Relation Name'] ?? '')) return total;
        const measured = node as typeof node & {
          'Shared Hit Blocks': number;
          'Shared Read Blocks': number;
        };
        return total + measured['Shared Hit Blocks'] + measured['Shared Read Blocks'];
      }, 0);
    };
    expect(await mediaBlocks()).toBeLessThan(64);
    await db.exec("DELETE FROM settings WHERE value='accepted'");
    expect(await mediaBlocks()).toBe(0);
  } finally {
    await db.close();
  }
});

async function fixture() {
  const db = await openTestDatabase();
  await db.exec(
    'CREATE TABLE objects(id TEXT PRIMARY KEY,deleted BIGINT,needs_verify BIGINT,kind TEXT);\n    CREATE INDEX object_verify ON objects(deleted,needs_verify,id);\n    CREATE TABLE segments(id TEXT PRIMARY KEY,deleted BIGINT,hidden BIGINT);\n    CREATE VIEW visible_segments AS SELECT * FROM segments WHERE hidden=0;\n    ',
  );
  await db.exec(
    `INSERT INTO objects SELECT lpad(n::text,8,'0'),0,0,'init' FROM generate_series(0,19999)n;ANALYZE objects`,
  );
  if (liveObjectsIndexSql) await db.exec(liveObjectsIndexSql);
  return db;
}
it('drives each media batch from requested IDs instead of scanning the live object population', async () => {
  const db = await fixture();
  try {
    await db.exec(`INSERT INTO segments SELECT id,0,0 FROM objects;
      UPDATE objects SET kind='seg'; ANALYZE segments; ANALYZE objects`);
    for (const size of [2, 8, 32, 64, 600]) {
      const ids = Array.from({ length: size }, (_, i) => String(i).padStart(8, '0'));
      const plan = planNodes(
        await db.prepare('EXPLAIN (FORMAT JSON) ' + hasMediaSql).all(JSON.stringify(ids)),
      );
      expect(
        plan.some(
          (node) =>
            node['Relation Name'] === 'objects' &&
            node['Node Type'].includes('Index') &&
            node['Index Cond']?.includes('id ='),
        ),
      ).toBe(true);
      expect(
        plan.some(
          (node) => node['Relation Name'] === 'segments' && node['Node Type'] === 'Seq Scan',
        ),
      ).toBe(false);
      expect(plan.some((node) => node['Index Name'] === 'object_verify')).toBe(false);
      expect((await db.prepare(hasMediaSql).get(JSON.stringify(ids)))!.count).toBe(size);
    }
  } finally {
    await db.close();
  }
});
it('preserves missing, deleted, hidden, duplicate and init dependency semantics', async () => {
  const db = await fixture();
  try {
    await db.exec(`INSERT INTO objects VALUES('visible',0,0,'seg'),('hidden',0,0,'seg'),('deleted',1,0,'init'),('tombstone',0,0,'seg');
      INSERT INTO segments VALUES('visible',0,0),('hidden',0,1),('tombstone',1,0);`);
    const has = async (ids: string[]) =>
      (await db.prepare(hasMediaSql).get(JSON.stringify(ids)))!.count === ids.length;
    expect(await has([])).toBe(true);
    expect(await has(['visible', '00000000'])).toBe(true);
    for (const ids of [['missing'], ['hidden'], ['deleted'], ['tombstone'], ['visible', 'visible']])
      expect(await has(ids)).toBe(false);
  } finally {
    await db.close();
  }
});
it('pages live objects in ID order using an index that supplies the ordering', async () => {
  const db = await fixture();
  try {
    const plan = planNodes(await db.prepare('EXPLAIN (FORMAT JSON) ' + liveObjectsSql).all(''));
    // PostgreSQL may choose the primary-key index when this fixture is entirely
    // live. Both are valid ordered walks; reject a scan/sort, not a cheaper index.
    expect(
      plan.some(
        (node) => node['Relation Name'] === 'objects' && node['Node Type'].includes('Index'),
      ),
    ).toBe(true);
    expect(plan.some((node) => node['Node Type'] === 'Sort')).toBe(false);
    await db.exec("UPDATE objects SET deleted=1 WHERE id IN('00000000','00000128')");
    const first = await db.prepare(liveObjectsSql).all<{ id: string }>('');
    const second = await db.prepare(liveObjectsSql).all<{ id: string }>(first.at(-1)!.id);
    expect(first).toHaveLength(128);
    expect(second).toHaveLength(128);
    expect(first[0].id).toBe('00000001');
    expect(first.at(-1)!.id).toBe('00000129');
    expect(second[0].id).toBe('00000130');
  } finally {
    await db.close();
  }
});
