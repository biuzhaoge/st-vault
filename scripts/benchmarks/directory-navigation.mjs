// Exercise the directory's actual scheduler, sampling policy and retained rows
// against the HTTP route. View time ends when every visible row has data.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'vite';

export async function directoryNavigation(origin, overview) {
  const server = await createServer({
    root: path.resolve('apps/ui'),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const load = (file) => server.ssrLoadModule('/src/features/timeline/' + file + '.ts');
    const [{ TrackLoader }, { trackData }, { directoryBucketCount }, blocksModule] =
      await Promise.all([
        load('track-loader'),
        load('track-data'),
        load('range-control'),
        overview ? load('directory-blocks') : undefined,
      ]);
    return {
      close: () => server.close(),
      async run(subjects, base, day, metrics) {
        let notify;
        const fetchRows = async (ids, from, to, buckets, signal, overviewRequest) => {
          const query = new URLSearchParams({
            ids: ids.join(','),
            from: String(from),
            to: String(to),
            buckets: String(buckets),
          });
          if (overviewRequest) query.set('overview', '1');
          const response = await fetch(origin + '/api/workbench?' + query, { signal });
          if (!response.ok) throw Error('Workbench ' + response.status);
          const rows = await response.json();
          assert.equal(rows.rows.length, ids.length);
          metrics.requests++;
          return rows;
        };
        const blocks = blocksModule && new blocksModule.DirectoryBlocks(fetchRows);
        const loader = new TrackLoader(
          async (ids, plan, signal) => {
            const args = [ids, plan.fromMs, plan.toMs, plan.buckets, signal];
            const result = await (blocks ? blocks.read(...args) : fetchRows(...args));
            return result.rows.map((row) => ({
              subjectId: row.subjectId,
              data: trackData(row, overview),
            }));
          },
          () => notify?.(),
        );
        const view = async (name, visible, fromMs, days) => {
          const toMs = fromMs + day * days;
          const buckets = overview
            ? directoryBucketCount(toMs - fromMs)
            : directoryBucketCount({ fromMs, toMs }, 720);
          const plan = { visible, fromMs, toMs, buckets, revision: 0 };
          const started = performance.now();
          const done = Promise.withResolvers();
          const timer = setTimeout(
            () => done.reject(Error('Directory view timed out: ' + name)),
            15000,
          );
          notify = () => {
            const rows = loader.getVisible(visible, fromMs, toMs, buckets);
            if ([...rows.values()].some((row) => row.failed))
              done.reject(Error('Directory row failed'));
            if (
              rows.size === visible.length &&
              [...rows.values()].every((row) => row.data?.coverage.buckets.length)
            )
              done.resolve();
          };
          try {
            loader.update(plan);
            notify();
            await done.promise;
            metrics[name].push(performance.now() - started);
          } finally {
            clearTimeout(timer);
            notify = undefined;
          }
        };
        try {
          await view('oneDay', subjects.slice(0, 6), base, 1);
          await view('sevenDays', subjects.slice(0, 6), base, 7);
          await view('halfDayPan', subjects.slice(0, 6), base + day / 2, 7);
          await view('scrollToNewRows', subjects.slice(6), base + day / 2, 7);
          await view('returnToRows', subjects.slice(0, 6), base + day / 2, 7);
        } finally {
          loader.close();
        }
      },
    };
  } catch (error) {
    await server.close();
    throw error;
  }
}
