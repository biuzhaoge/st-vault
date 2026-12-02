import { usePageVisible } from '../../shared/lib/page-visibility';
import { asRow } from './track-preview';
import { startTransition, useEffect, useReducer, useRef, useState } from 'react';
import type { SyncTopic } from '@st-vault/api-schema';
import { useSyncRefresh } from '../../shared/lib/sync';
import type { ViewWindow } from './range-control';
import { trackData, type TrackData } from './track-data';
import { TrackLoader, type TrackPlan } from './track-loader';
import { readWorkbench } from './workbench-read';
import { DirectoryBlocks } from './directory-blocks';

const trackTopics: SyncTopic[] = ['timeline', 'personal', 'seen'];

export function useTrackData(plan: Omit<TrackPlan, 'revision'>): TrackLoader {
  const visiblePage = usePageVisible();
  const [revision, setRevision] = useState(0);
  const [, changed] = useReducer((value: number) => value + 1, 0),
    loader = useRef<TrackLoader | null>(null);
  const [blocks] = useState(() => new DirectoryBlocks(readWorkbench));
  loader.current ??= new TrackLoader(
    async (ids, current, signal) => {
      const packet = await blocks.read(
        ids,
        current.fromMs,
        current.toMs,
        current.buckets,
        signal,
        current.stepMs,
      );
      return packet.rows.map((row) => ({
        subjectId: row.subjectId,
        data: trackData(row, true),
      }));
    },
    () => startTransition(changed),
  );
  const latest = useRef(plan);
  latest.current = plan;
  const visible = plan.visible.join('|');
  useEffect(() => {
    if (visiblePage) loader.current!.update({ ...latest.current, revision });
    else loader.current!.suspend();
  }, [
    visiblePage,
    visible,
    plan.fromMs,
    plan.toMs,
    plan.buckets,
    plan.stepMs,
    plan.paused,
    revision,
  ]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current) loader.current?.close();
      });
    };
  }, []);
  useSyncRefresh(
    trackTopics,
    (_signal, change) => {
      const ids = change?.timelineSubjectIds;
      if (!ids) {
        blocks.invalidate(undefined, change?.timelineWindow);
        setRevision((value) => value + 1);
      } else {
        for (const id of ids) {
          const windows = change?.timelineRanges?.filter((range) => range.subjectId === id) ?? [];
          if (windows.length || change?.timelineWindow) {
            const known = loader.current?.published(id);
            if (known) blocks.restore(asRow(known.data), known.plan.buckets, known.plan.stepMs);
          }
          for (const window of windows.length ? windows : [change?.timelineWindow])
            blocks.invalidate([id], window);
        }
        loader.current?.invalidate(ids, change?.timelineWindow, change?.timelineRanges);
      }
      return Promise.resolve();
    },
    true,
    '',
    { readOnMount: false },
  );
  return loader.current;
}

export function useFocusTrackData(
  subjectId: string | null,
  window: ViewWindow,
  queryScope: ViewWindow,
  buckets: number,
): TrackData | undefined {
  const [result, setResult] = useState<{ id: string; data: TrackData } | null>(null);
  useSyncRefresh(
    trackTopics,
    async (signal, change) => {
      if (!subjectId || window.toMs <= window.fromMs) return;
      if (
        change?.timelineWindow &&
        (change.timelineWindow.toMs <= window.fromMs || change.timelineWindow.fromMs >= window.toMs)
      )
        return;
      const packet = await readWorkbench([subjectId], window.fromMs, window.toMs, buckets, signal);
      if (!signal.aborted && packet.rows[0])
        setResult({ id: subjectId, data: trackData(packet.rows[0]) });
    },
    !!subjectId,
    `${subjectId}:${queryScope.fromMs}:${queryScope.toMs}:${buckets}`,
    { timelineSubjectId: subjectId ?? undefined },
  );
  return result?.id === subjectId ? result.data : undefined;
}
