import { expect, it } from 'vitest';
import { initializeCatalogSchema } from '../database/catalog-schema.js';
import { openTestDatabase } from './postgres.test-support.js';
import { createCoverageReader } from './coverage-reader.js';
import { PersonalStore } from './personal-store.js';
import { DirectoryHours, readDirectoryTiles } from './directory-hours.js';

it('materializes old footage on demand and invalidates only changed hours', async () => {
  const db = await openTestDatabase();
  const hour = 3600000;
  const id = 'stripchat:7';
  const ranges = [
    { fromMs: 0, toMs: hour },
    { fromMs: hour * 12, toMs: hour * 13 },
  ];
  const read = () => readDirectoryTiles(db, [id], ranges, 900000);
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
    expect((await read()).pending).toHaveLength(8);
    while (await store.buildRequested()) {
      /* drain the two nonadjacent windows */
    }
    let result = await read();
    expect(result.pending).toEqual([]);
    expect(result.tiles[0]?.cell).toMatchObject({
      fromMs: 50,
      toMs: 51,
      coveredMs: 1,
      publicMs: 1000,
      unread: true,
    });
    await db.exec(`UPDATE status_intervals SET "end"=1500 WHERE subject='stripchat:7'`);
    expect((await read()).pending).toEqual([{ subject: id, start: 0, published: true }]);
    await store.buildRequested();
    expect((await read()).tiles[0].cell.publicMs).toBe(1500);
    await db.exec("DELETE FROM coverage_minutes WHERE subject='stripchat:7'");
    await read();
    await store.buildRequested();
    result = await read();
    expect(result.tiles[0]?.cell).toMatchObject({ coveredMs: 0, fromMs: null, unread: false });
  } finally {
    await store.close();
    await db.close();
  }
});

it('publishes a visible gap ahead of queued refreshes that already have a usable tile', async () => {
  const db = await openTestDatabase();
  const store = new DirectoryHours(
    db,
    createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
  );
  const read = (subject: string) =>
    readDirectoryTiles(db, [subject], [{ fromMs: 0, toMs: 900000 }], 900000);
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('a',1,'hot'),('b',2,'cold');
      INSERT INTO coverage_minutes VALUES('a',0,'[[0,10]]','[0]','[10]',1,10,1,1);`);
    await read('a');
    await store.buildRequested();
    await db.exec(`UPDATE coverage_minutes SET covered_ms=20,spans='[[0,20]]' WHERE subject='a';
      INSERT INTO coverage_minutes VALUES('b',0,'[[0,15]]','[0]','[15]',1,15,1,1);`);
    expect((await read('a')).pending[0]?.published).toBe(true);
    expect((await read('b')).pending).toHaveLength(1);
    await store.buildRequested();
    expect((await read('b')).pending).toEqual([]);
    expect((await read('a')).pending[0]?.published).toBe(true);
    await store.buildRequested();
    expect((await read('a')).tiles[0].cell.coveredMs).toBe(20);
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
  async function cell(published = false) {
    const first = await readDirectoryTiles(db, [id], ranges, 900000);
    expect(first.pending).toEqual([
      { subject: id, start: 0, ...(published && { published: true }) },
    ]);
    if (published) expect(first.tiles[0].cell.coveredMs).toBe(50);
    expect(await store.buildRequested()).toBe(true);
    return (await readDirectoryTiles(db, [id], ranges, 900000)).tiles[0]?.cell;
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
    expect(await cell(true)).toMatchObject({
      unread: true,
      seen: true,
      seenSpans: [{ fromMs: 50, toMs: 75 }],
      unreadSpans: [{ fromMs: 75, toMs: 100 }],
    });
    await db.exec(`INSERT INTO media_selections(id,subject,from_ms,to_ms,mode,cutoff,personal,deletion,created)
      VALUES('sel','s',50,100,'all',0,0,0,0);
      INSERT INTO selection_units VALUES('sel','u');
      INSERT INTO favorite_commands(id,seq,subject,selection,liked,total,created) VALUES('fav',1,'s','sel',1,1,0);`);
    expect(await cell(true)).toMatchObject({ favorite: true });
    await db.exec(`INSERT INTO media_deletions(id,subject,state,total,from_ms,to_ms,created,updated)
      VALUES('job','s','queued',1,50,100,0,0);
      INSERT INTO deletion_units VALUES('job','u');
      INSERT INTO deletion_items VALUES('job',1,'p');`);
    expect(await cell()).toBeUndefined();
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
    db.postgres.transaction(
      () => readDirectoryTiles(db, ['s'], [{ fromMs: 0, toMs: 3600000 }], 900000),
      {
        readOnly: true,
        repeatableRead: true,
      },
    );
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
    expect((await read()).pending.map((key) => key.start)).toEqual([0, 900000, 1800000, 2700000]);
    await store.buildRequested();
    await store.close();
    await store.initialize();
    const result = await read();
    expect(result.pending).toHaveLength(0);
    expect(result.tiles[0]?.cell.privateMs).toBe(200);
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
          "SELECT tablename FROM pg_tables WHERE schemaname='stv_directory_cache' AND tablename IN (?,?,?,?)",
        )
        .all(
          db.schema + '_hours',
          db.schema + '_progress',
          db.schema + '_tiles',
          db.schema + '_migration',
        );
    expect(await derived()).toHaveLength(4);
    await store.close();
    await db.exec(`DROP SCHEMA "${db.schema}" CASCADE`);
    expect(await derived()).toHaveLength(0);
  } finally {
    await db.close();
  }
});

it('keeps bounded, disjoint marks across interleaved units and rebuilds old boolean-only hours', async () => {
  const db = await openTestDatabase();
  const store = new DirectoryHours(
    db,
    createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
  );
  const read = () => readDirectoryTiles(db, ['s'], [{ fromMs: 0, toMs: 3600000 }], 900000);
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'dense');
      INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision)
        SELECT 'u'||i,'s',i*10,(i+1)*10,i*10,i*10,i FROM generate_series(0,15) i;
      INSERT INTO segments(id,subject,epoch,sequence,media,start,"end",json)
        SELECT id,subject,'e',id,'m',start,"end",'{}' FROM recording_units;
      INSERT INTO unit_segments SELECT id,id FROM recording_units;
      INSERT INTO unit_seen_ranges SELECT id,subject,1000,start+5 FROM recording_units;
      INSERT INTO unit_favorites SELECT id,0 FROM recording_units WHERE start%20=0;
      INSERT INTO coverage_minutes VALUES('s',0,'[[0,160]]','[0]','[160]',1,160,1,1);
      UPDATE directory_hours SET ready=2,cells='[[0,0,160,160,7,0,0,0]]'::jsonb WHERE subject='s';`);
    await store.close();
    await store.initialize();
    expect((await read()).pending.map((key) => key.start)).toEqual([0, 900000, 1800000, 2700000]);
    await store.buildRequested();
    const cell = (await read()).tiles[0].cell;
    const ranges = (step: number, offset: number, length: number) =>
      Array.from({ length: 4 }, (_, i) => ({
        fromMs: i * step + offset,
        toMs: i * step + offset + length,
      }));
    expect(cell.seenSpans).toEqual(ranges(10, 0, 5));
    expect(cell.unreadSpans).toEqual(ranges(10, 5, 5));
    expect(cell.favoriteSpans).toEqual(ranges(20, 0, 10));
  } finally {
    await store.close();
    await db.close();
  }
});

it('publishes three levels on writes without opening the directory and rebuilds just the changed quarter', async () => {
  const db = await openTestDatabase();
  const q = 900000,
    h = 4 * q;
  const raw = createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test'));
  const windows: number[][] = [];
  const store = new DirectoryHours(db, (args) => {
    windows.push([args.from, args.to]);
    return raw(args);
  });
  const read = (step: 900000 | 1800000 | 3600000, from = 0, to = h * 2) =>
    readDirectoryTiles(db, ['s'], [{ fromMs: from, toMs: to }], step);
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'fresh');
      INSERT INTO coverage_minutes VALUES('s',0,'[[50,51]]','[50]','[51]',1,1,1,1);
      INSERT INTO coverage_minutes VALUES('s',3600000,'[[5,10]]','[5]','[10]',1,5,1,1)`);
    while (await store.backfill(false)) {
      /* publish both hours independently */
    }
    expect((await read(900000)).tiles).toHaveLength(2);
    expect((await read(3600000)).tiles).toHaveLength(2);
    expect((await read(1800000)).tiles).toHaveLength(2);
    const coarse = await read(3600000, 0, h);
    expect(coarse.pending).toEqual([]);
    expect(coarse.sqlRows).toBe(1);
    expect(coarse.tiles[0].cell).toMatchObject({ fromMs: 50, toMs: 51, coveredMs: 1 });
    expect(await db.prepare('SELECT count(*) AS n FROM directory_tiles').get()).toEqual({ n: 6 });
    windows.length = 0;
    await db.exec(
      "UPDATE coverage_minutes SET spans='[[50,55]]',covered_ms=5 WHERE subject='s' AND minute=0",
    );
    const extending = await read(1800000, 0, h);
    expect(extending.tiles[0].cell.coveredMs).toBe(1);
    expect(extending.pending).toEqual([{ subject: 's', start: 0, published: true }]);
    await store.backfill(false);
    expect(windows).toEqual([[0, q]]);
    expect((await read(1800000)).tiles[0].cell.coveredMs).toBe(5);
    // A hard deletion immediately masks the hit quarter and its two ancestors.
    await db.exec("DELETE FROM coverage_minutes WHERE subject='s' AND minute=0");
    expect((await read(900000)).pending).toEqual([{ subject: 's', start: 0 }]);
    expect((await read(3600000)).tiles[0].start).toBe(h);
    expect((await read(1800000, 0, h)).tiles).toEqual([]);
    await store.backfill(false);
    expect((await read(3600000)).tiles[0].cell.coveredMs).toBe(5);
    expect((await read(900000, 0, q)).pending).toEqual([]);
  } finally {
    await store.close();
    await db.close();
  }
});

it('reuses a published legacy hour without reading its original minute or status histories', async () => {
  const db = await openTestDatabase();
  const ranges: number[][] = [];
  const raw = createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test'));
  const store = new DirectoryHours(db, (args) => {
    ranges.push([args.from, args.to]);
    return raw(args);
  });
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'migrating');
      INSERT INTO directory_hours(subject,hour,ready,cells) VALUES('s',0,3,'[[0,50,51,1,2,0,0,0]]'),('s',3600000,3,'[]');`);
    const read = () => readDirectoryTiles(db, ['s'], [{ fromMs: 0, toMs: 3600000 }], 1800000);
    expect((await read()).pending).toHaveLength(2);
    await store.buildRequested();
    expect(ranges).toEqual([]);
    expect((await read()).tiles[0].cell).toMatchObject({ coveredMs: 1, fromMs: 50, toMs: 51 });
    expect((await read()).pending).toEqual([]);
  } finally {
    await store.close();
    await db.close();
  }
});

it('masks disjoint admitted units immediately and restores both if the command fails', async () => {
  const db = await openTestDatabase();
  const store = new DirectoryHours(
    db,
    createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
  );
  const read = () => readDirectoryTiles(db, ['s'], [{ fromMs: 0, toMs: 10800000 }], 900000);
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'commands');
      INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision)
        SELECT 'u'||i,'s',i*3600000,i*3600000+10,i*3600000,i*3600000,0 FROM generate_series(0,2) i;
      INSERT INTO segments(id,subject,epoch,sequence,media,start,"end",json)
        SELECT id,subject,'e',id,'m',start,"end",'{}' FROM recording_units;
      INSERT INTO unit_segments SELECT id,id FROM recording_units;
      INSERT INTO coverage_minutes SELECT 's',start,'[[0,10]]','[0]','[10]',1,10,1,1 FROM recording_units;`);
    while (await store.backfill(false)) {
      /* drain the persisted local writes */
    }
    expect((await read()).tiles.map((t) => t.start)).toEqual([0, 3600000, 7200000]);
    await db.exec(`INSERT INTO media_deletions(id,subject,state,total,created,updated) VALUES('job','s','planned',0,0,0);
      INSERT INTO deletion_intents(job,subject,payload,cutoff,personal,phase,from_ms,to_ms)
        VALUES('job','s','{"kind":"range","mode":"all","patch":{"includeUnitIds":["u2"]}}',1,0,'units',0,10);
      UPDATE media_deletions SET state='preparing' WHERE id='job';`);
    expect((await read()).tiles.map((t) => t.start)).toEqual([3600000]);
    const admitted = await read();
    expect(admitted.pending.map((t) => t.start)).toEqual([0, 7200000]);
    expect(admitted.subjects[0]?.visibleUnitRanges).toEqual([
      { fromMs: 0, toMs: 900000, revision: admitted.revision, spans: [] },
      { fromMs: 7200000, toMs: 8100000, revision: admitted.revision, spans: [] },
    ]);
    while (await store.backfill(false)) {
      /* publish the confirmed logical delete */
    }
    expect((await read()).tiles.map((t) => t.start)).toEqual([3600000]);
    await db.exec("UPDATE media_deletions SET state='failed' WHERE id='job'");
    const restored = await read();
    expect(restored.pending.map((t) => t.start)).toEqual([0, 7200000]);
    expect(restored.subjects[0]?.visibleUnitRanges?.map((range) => range.spans)).toEqual([
      [{ fromMs: 0, toMs: 10 }],
      [{ fromMs: 7200000, toMs: 7200010 }],
    ]);
    while (await store.backfill(false)) {
      /* no file was physically deleted */
    }
    expect((await read()).tiles.map((t) => t.start)).toEqual([0, 3600000, 7200000]);
  } finally {
    await store.close();
    await db.close();
  }
});

it('clips visibility to each requested window and keeps every surviving unit within the display budget', async () => {
  const db = await openTestDatabase();
  const store = new DirectoryHours(
    db,
    createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test')),
  );
  const ranges = [
    { fromMs: 0, toMs: 1000 },
    { fromMs: 2000, toMs: 3000 },
  ];
  const read = async (ids: string[]) =>
    (await readDirectoryTiles(db, ['s'], ranges, 900000, ids)).subjects[0];
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('s',1,'visible');
      INSERT INTO recording_units(id,subject,start,"end",sample,last_start,created_revision)
        SELECT 'u'||i,'s',i*100,i*100+10,i*100,i*100,i FROM generate_series(0,29) i;
      INSERT INTO segments(id,subject,epoch,sequence,media,start,"end",json)
        SELECT id,subject,'e',id,'m',start,"end",'{}' FROM recording_units;
      INSERT INTO unit_segments SELECT id,id FROM recording_units;`);
    expect((await read([])).visibleUnitRanges).toBeUndefined();
    const dense = (await read(['s'])).visibleUnitRanges!;
    expect(dense.map(({ fromMs, toMs }) => ({ fromMs, toMs }))).toEqual(ranges);
    for (const { fromMs, toMs, spans } of dense) {
      expect(spans.length).toBeLessThanOrEqual(4);
      for (let start = fromMs; start < toMs; start += 100)
        expect(spans.some((span) => span.fromMs <= start && span.toMs >= start + 10)).toBe(true);
    }
    await db.exec(`INSERT INTO unit_favorites VALUES('u5',0);
      INSERT INTO media_selections(id,subject,from_ms,to_ms,mode,cutoff,personal,deletion,created)
        VALUES('pending-like','s',2200,2210,'all',28,0,0,0);
      INSERT INTO selection_units VALUES('pending-like','u22');
      INSERT INTO favorite_commands(id,seq,subject,selection,liked,total,created) VALUES('fav',1,'s','pending-like',1,1,0);
      INSERT INTO media_deletions(id,subject,state,total,created,updated) VALUES('job','s','preparing',0,0,0);
      INSERT INTO deletion_intents(job,subject,payload,cutoff,personal,phase,from_ms,to_ms)
        VALUES('job','s','{"kind":"range","mode":"unliked","protectedFavorites":{"u1":true},"patch":{"excludeUnitIds":["u28"]}}',28,0,'units',0,3000);`);
    expect((await read([])).visibleUnitRanges?.map(({ spans }) => spans)).toEqual([
      [
        { fromMs: 100, toMs: 110 },
        { fromMs: 500, toMs: 510 },
      ],
      [
        { fromMs: 2200, toMs: 2210 },
        { fromMs: 2800, toMs: 2810 },
        { fromMs: 2900, toMs: 2910 },
      ],
    ]);
    // A historical archive still indexing units cannot prove a window empty.
    await db.exec('UPDATE unit_index SET ready=0');
    expect((await read([])).visibleUnitRanges).toBeUndefined();
  } finally {
    await store.close();
    await db.close();
  }
});

it('resumes the old 120-minute layout per subject and retires it only after publishing half-hours', async () => {
  const db = await openTestDatabase(),
    h = 3600000;
  const raw = createCoverageReader(db, new PersonalStore(db), () => Promise.resolve('test'));
  const source: number[] = [];
  const make = () =>
    new DirectoryHours(db, (args) => {
      source.push(args.from);
      return raw(args);
    });
  let store = make();
  try {
    await initializeCatalogSchema(db, 0);
    await store.initialize();
    await db.exec(`INSERT INTO subjects(id,provider_id,handle) VALUES('a',1,'first'),('b',2,'second');
      INSERT INTO directory_hours(subject,hour,ready) VALUES('a',0,7),('a',7200000,7),('b',0,7);
      INSERT INTO directory_tiles(subject,step,start,ready,cells)
        SELECT subject,900000,hour,2,jsonb_build_array(jsonb_build_array(0,hour+10,hour+11,1,2,0,0,0))
        FROM directory_hours;
      INSERT INTO directory_tiles(subject,step,start,ready,cells)
        SELECT subject,7200000,hour,2,'[]'::jsonb FROM directory_hours;
      DELETE FROM directory_migration;`);
    await store.close();
    store = make();
    await store.initialize();
    expect(await store.migrationStatus()).toMatchObject({
      total: 2,
      processed: 0,
      pending: 2,
      state: 'waiting',
    });
    const initial = await readDirectoryTiles(db, ['a'], [{ fromMs: 0, toMs: h }], 1800000);
    expect(initial.pending).toEqual([{ subject: 'a', start: 0 }]);
    expect(await store.backfill()).toBe(true);
    expect(
      (await readDirectoryTiles(db, ['a'], [{ fromMs: 0, toMs: h }], 1800000)).tiles[0].cell
        .coveredMs,
    ).toBe(1);
    expect(
      await db.prepare("SELECT cursor_hour FROM directory_migration WHERE subject='a'").get(),
    ).toEqual({ cursor_hour: 0 });
    expect(
      await db.prepare('SELECT count(*) n FROM directory_tiles WHERE step=7200000').get(),
    ).toEqual({ n: 3 });
    await store.close();
    store = make();
    await store.initialize();
    expect(
      await db.prepare("SELECT cursor_hour FROM directory_migration WHERE subject='a'").get(),
    ).toEqual({ cursor_hour: 0 });
    await db.exec("INSERT INTO subjects(id,provider_id,handle) VALUES('new',3,'new')");
    while ((await store.migrationStatus()).pending) expect(await store.backfill()).toBe(true);
    expect(await store.migrationStatus()).toMatchObject({
      total: 2,
      processed: 2,
      pending: 0,
      state: 'idle',
    });
    expect(
      await db.prepare('SELECT count(*) n FROM directory_tiles WHERE step=7200000').get(),
    ).toEqual({ n: 0 });
    expect(
      (await readDirectoryTiles(db, ['a', 'b'], [{ fromMs: 0, toMs: 3 * h }], 1800000)).tiles,
    ).toHaveLength(3);
    expect(source).toEqual([]);
  } finally {
    await store.close();
    await db.close();
  }
});
