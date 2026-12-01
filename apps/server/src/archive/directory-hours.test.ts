import { expect, it } from 'vitest';
import { initializeCatalogSchema } from '../database/catalog-schema.js';
import { openTestDatabase } from './postgres.test-support.js';
import { createCoverageReader } from './coverage-reader.js';
import { PersonalStore } from './personal-store.js';
import { DirectoryHours, readDirectoryHours } from './directory-hours.js';

it('materializes old footage on demand and invalidates only changed hours', async () => {
  const db = await openTestDatabase();
  const hour = 3600000;
  const id = 'stripchat:7';
  const ranges = [
    { fromMs: 0, toMs: hour },
    { fromMs: hour * 12, toMs: hour * 13 },
  ];
  const read = () => readDirectoryHours(db, [id], ranges);
  const store = new DirectoryHours(
    db,
    createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
  );
  try {
    await initializeCatalogSchema(db, 0);
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('stripchat:7',7,'sample');
      INSERT INTO coverage_minutes VALUES('stripchat:7',0,'[[50,51]]','[50]','[51]',1,1,1,1);
      INSERT INTO status_intervals VALUES('stripchat:7',0,1000,'PUBLIC');`);
    await store.initialize();
    expect((await read()).pending).toHaveLength(2);
    while (await store.buildRequested()) {
      /* drain the two nonadjacent windows */
    }
    let result = await read();
    expect(result.pending).toEqual([]);
    expect(result.hours[0].cells[0]).toMatchObject({
      fromMs: 50,
      toMs: 51,
      coveredMs: 1,
      publicMs: 1000,
      unread: true,
    });
    await db.exec(`UPDATE status_intervals SET "end"=1500 WHERE subject='stripchat:7'`);
    expect((await read()).pending).toEqual([{ subject: id, hour: 0 }]);
    await store.buildRequested();
    expect((await read()).hours[0].cells[0].publicMs).toBe(1500);
    await db.exec("DELETE FROM coverage_minutes WHERE subject='stripchat:7'");
    await read();
    await store.buildRequested();
    result = await read();
    expect(result.hours[0].cells[0]).toMatchObject({ coveredMs: 0, fromMs: null, unread: false });
  } finally {
    await store.close();
    await db.close();
  }
});

it('refreshes pending likes, viewed ranges and accepted deletions before physical cleanup', async () => {
  const db = await openTestDatabase();
  const id = 's';
  const store = new DirectoryHours(
    db,
    createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
  );
  const ranges = [{ fromMs: 0, toMs: 3600000 }];
  async function cell() {
    const first = await readDirectoryHours(db, [id], ranges);
    expect(first.pending).toEqual([{ subject: id, hour: 0 }]);
    expect(await store.buildRequested()).toBe(true);
    return (await readDirectoryHours(db, [id], ranges)).hours[0].cells[0];
  }
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'test');
      INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision) VALUES('u','s',50,100,50,50,0);
      INSERT INTO segments(id,subject,epoch,sequence,media,start,"end",json) VALUES('p','s','e','1','m',50,100,'{}');
      INSERT INTO unit_segments VALUES('p','u');
      INSERT INTO coverage_minutes VALUES('s',0,'[[50,100]]','[50]','[100]',1,50,1,1);`);
    expect(await cell()).toMatchObject({
      unread: true,
      seen: false,
      favorite: false,
      coveredMs: 50,
    });
    await db.exec("INSERT INTO unit_seen_ranges VALUES('u','s',100,75)");
    expect(await cell()).toMatchObject({ unread: true, seen: true });
    await db.exec(`INSERT INTO media_selections(id,subject,from_ms,to_ms,mode,cutoff,personal,deletion,created)
      VALUES('sel','s',50,100,'all',0,0,0,0);
      INSERT INTO selection_units VALUES('sel','u');
      INSERT INTO favorite_commands(id,seq,subject,selection,liked,total,created) VALUES('fav',1,'s','sel',1,1,0);`);
    expect(await cell()).toMatchObject({ favorite: true });
    await db.exec(`INSERT INTO media_deletions(id,subject,state,total,from_ms,to_ms,created,updated)
      VALUES('job','s','queued',1,50,100,0,0);
      INSERT INTO deletion_units VALUES('job','u');
      INSERT INTO deletion_items VALUES('job',1,'p');`);
    expect(await cell()).toMatchObject({ coveredMs: 0, favorite: false, seen: false });
    await db.exec("DELETE FROM media_deletions WHERE id='job'");
    expect(await cell()).toMatchObject({ coveredMs: 50, favorite: true });
  } finally {
    await store.close();
    await db.close();
  }
});

it('discards an aggregate if the source changes during its snapshot, and reuses completed hours after reopening', async () => {
  const db = await openTestDatabase();
  const coverage = createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test'));
  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const store = new DirectoryHours(db, async (args) => {
    const value = await coverage(args);
    entered();
    await release;
    return value;
  });
  const read = () =>
    db.postgres.transaction(() => readDirectoryHours(db, ['s'], [{ fromMs: 0, toMs: 3600000 }]), {
      readOnly: true,
      repeatableRead: true,
    });
  try {
    await initializeCatalogSchema(db, 0);
    await db.exec("INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'test')");
    await store.initialize();
    await read();
    const building = store.buildRequested();
    await started;
    await db.exec("INSERT INTO status_intervals VALUES('s',0,200,'PRIVATE')");
    resume();
    await building;
    expect((await read()).pending).toHaveLength(1);
    await store.buildRequested();
    await store.close();
    await store.initialize();
    const result = await read();
    expect(result.pending).toHaveLength(0);
    expect(result.hours[0].cells[0].privateMs).toBe(200);
    await db.exec('DELETE FROM status_intervals; DELETE FROM subjects');
    expect((await read()).subjects).toEqual([]);
    expect(await db.prepare('SELECT * FROM directory_hours').all()).toEqual([]);
  } finally {
    resume();
    await store.close();
    await db.close();
  }
});

it('keeps the original portable table set and removes the derived tables with their catalog', async () => {
  const db = await openTestDatabase();
  const tables = () =>
    db
      .prepare(
        'SELECT tablename FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename',
      )
      .all();
  try {
    await initializeCatalogSchema(db, 0);
    const original = await tables();
    const store = new DirectoryHours(
      db,
      createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
    );
    await store.initialize();
    expect(await tables()).toEqual(original);
    const derived = () =>
      db
        .prepare(
          "SELECT tablename FROM pg_tables WHERE schemaname='stv_directory_cache' AND tablename IN (?,?)",
        )
        .all(db.schema + '_hours', db.schema + '_progress');
    expect(await derived()).toHaveLength(2);
    await store.close();
    await db.exec(`DROP SCHEMA "${db.schema}" CASCADE`);
    expect(await derived()).toHaveLength(0);
  } finally {
    await db.close();
  }
});
