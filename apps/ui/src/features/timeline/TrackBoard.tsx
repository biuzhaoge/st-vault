import { useTranslation } from 'react-i18next';
import { flushSync } from 'react-dom';
import { tr } from '../../shared/lib/i18n';
import {
  forwardRef,
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type CSSProperties,
} from 'react';
import { directoryStepMs, subjectDirectory, type Subject } from '@st-vault/api-schema';
import { clockLabel, dayLabel } from '../../shared/lib/date-label';
import {
  DAY_MS,
  aggregateWindow,
  directoryBucketCount,
  viewPanRatio,
  type ViewWindow,
} from './range-control';
import { useTrackData } from './use-track-data';
import { useTrackPresentation } from './use-track-presentation';
import {
  SUBJECT_ROW_HEIGHT,
  virtualRows,
  reconcileRowViewport,
  revealRowViewport,
  restoreRowViewport,
} from '../directory/virtual-list';
import type { ListPosition } from '../../shared/lib/workspace-state';
import { SubjectPreview } from '../directory/SubjectPreview';
import { useRowMotion } from '../directory/use-row-motion';
import { DirectoryRowNumber, RecordingMode } from '../directory/RecordingMode';
import { UnfollowButton } from '../directory/UnfollowButton';
import { useSyncClock } from '../../shared/lib/sync';
import { liveCoverRefreshMs } from '../../shared/lib/image-loader';
import { TimeRangeControl } from './TimeRangeControl';
import { indicateRow, panTimeline, joinTimelinePan } from '../../design/motion';
import {
  TimelineBands,
  TimelineRails,
  TrackLoading,
  TrackSweep,
  type TrackData,
} from './TimelineBands';
import { snapCoverageRange } from './selection-range';
import { calendarDivisions } from './ruler';
import { TrackGestureSession, type TrackGesture } from './track-gesture';
import { useLayoutMotion } from '../../design/use-layout-motion';
import { Icon } from '../../design/Icon';
import { TimelineHoverPreview, type TimelineHoverHandle } from './TimelineHoverPreview';
import { hoverMediaTime } from './hover-preview';
import { fullCalendar, type ArchiveCalendar, type TimelineScale } from './archive-calendar';

import type { RowAnchor } from '../player/row-anchor';
import type { PlaybackClock } from '../player/playback-clock';
export type { RowAnchor } from '../player/row-anchor';
const PAN_LAYERS =
  '.track-lane > .timeline-scene, .timeline-grid > .timeline-scene, .time-ruler-row .timeline-ruler > .timeline-scene, .selection-timeline > .timeline-scene';
const SCROLL_SETTLE_MS = 120;
const SELECTION_HIT_SIZE = 32;
const TrackGrid = memo(function TrackGrid({
  fromMs,
  toMs,
  nowMs,
  scale,
}: ViewWindow & { nowMs: number; scale: TimelineScale }) {
  const divisions = useMemo(
    () =>
      calendarDivisions(fromMs, toMs, DAY_MS, scale).map((tick) => (
        <i
          key={tick.atMs}
          className={`division-${tick.level}`}
          data-window-edge={tick.position === 0 ? 'start' : tick.position === 1 ? 'end' : undefined}
          style={{ left: `${tick.position * 100}%` }}
        />
      )),
    [fromMs, toMs, scale],
  );
  return (
    <div className="timeline-grid-anchor" aria-hidden="true">
      <div className="timeline-grid">
        <div className="timeline-scene">
          {scale.duration > 0 && nowMs >= fromMs - DAY_MS && nowMs < toMs + DAY_MS && (
            <div
              className="live-now-line"
              style={{ left: `${100 * scale.position(nowMs)}%` }}
              data-at={nowMs}
            />
          )}
          {divisions}
        </div>
      </div>
    </div>
  );
});
interface SelectionDraft {
  id: string;
  range: ViewWindow;
  keyboardOrigin?: HTMLElement;
}
interface SelectionOverlayHandle {
  update: (draft: SelectionDraft | null) => void;
}
// Keep frame-by-frame drawing state out of the board: its rows contain hundreds
// of coverage spans that do not change while drawing.
const SelectionOverlay = forwardRef<
  SelectionOverlayHandle,
  {
    subjects: Subject[];
    selectedId: string | null;
    selection: ViewWindow;
    fromMs: number;
    toMs: number;
    count: number;
    widthPx: number;
    timelineStartMs: number;
    nowMs: number;
    scale: TimelineScale;
    selectionGeneration: number;
    onCommit: (subject: Subject, range: ViewWindow) => void;
    onDraft: (draft: SelectionDraft | null) => void;
  }
>(function SelectionOverlay(
  {
    subjects,
    selectedId,
    selection,
    fromMs,
    toMs,
    count,
    widthPx,
    timelineStartMs,
    nowMs,
    scale,
    selectionGeneration,
    onCommit,
    onDraft,
  },
  ref,
) {
  const [draft, setDraft] = useState<SelectionDraft | null>(null);
  useImperativeHandle(ref, () => ({ update: setDraft }), []);
  const shownSelection = draft?.range ?? selection,
    shownId = draft?.id ?? selectedId;
  const selectionLeft = 100 * scale.position(shownSelection.fromMs),
    selectionRight = 100 * scale.position(shownSelection.toMs);
  const selectedIndex = useMemo(
    () => (shownId === null ? -1 : subjects.findIndex((subject) => subject.id === shownId)),
    [subjects, shownId],
  );
  const selectionVisible =
    shownId !== null &&
    selectedIndex >= 0 &&
    selectedIndex < count &&
    selectionRight > selectionLeft &&
    shownSelection.toMs > fromMs - DAY_MS &&
    shownSelection.fromMs < toMs + DAY_MS;
  const selectionInView = selectionVisible && selectionRight > 0 && selectionLeft < 100;
  // Endpoints keep their exact times. Only the transparent input targets move
  // inward at the viewport limits, or share the row vertically on very short recordings.
  const startPx = (widthPx * selectionLeft) / 100;
  const endPx = (widthPx * selectionRight) / 100;
  const hitLeft = (x: number) =>
    Math.max(0, Math.min(widthPx - SELECTION_HIT_SIZE, x - SELECTION_HIT_SIZE / 2));
  const startHit = hitLeft(startPx);
  const endHit = hitLeft(endPx);
  const limits = draft?.keyboardOrigin
    ? { fromMs: Math.max(fromMs, timelineStartMs), toMs: Math.min(toMs, nowMs) }
    : { fromMs: timelineStartMs, toMs: nowMs };
  const root = useRef<HTMLDivElement>(null);
  useLayoutMotion(
    root,
    `${selectedId}:${selectedIndex}:${fromMs}:${toMs}:${selectionGeneration}:${draft ? 'gesture' : 'settled'}`,
    draft ? 'drawing' : `${shownSelection.fromMs}:${shownSelection.toMs}:${selectionVisible}`,
  );
  return (
    <div className="selection-timeline">
      {/* View panning owns the scene; local FLIP measures inside that moving origin. */}
      <div className="timeline-scene">
        <div className="selection-row-motion" ref={root}>
          <div
            className={`range-selection${draft ? ' is-drawing' : ''}`}
            role="region"
            aria-label={tr('取画面选区')}
            data-selected-subject={shownId ?? ''}
            data-split-edges={endHit - startHit < SELECTION_HIT_SIZE || undefined}
            data-motion-key="selection"
            data-from={shownSelection.fromMs}
            data-to={shownSelection.toMs}
            aria-hidden={!selectionInView}
            onBlur={(event) => {
              if (draft?.keyboardOrigin && !event.currentTarget.contains(event.relatedTarget))
                onDraft(null);
            }}
            style={{
              top: Math.max(0, Math.min(count - 1, selectedIndex)) * SUBJECT_ROW_HEIGHT,
              height: SUBJECT_ROW_HEIGHT,
              opacity: selectionVisible ? 1 : 0,
              left: `${selectionLeft}%`,
              width: `${Math.max(0, selectionRight - selectionLeft)}%`,
            }}
          >
            {(!draft || draft.keyboardOrigin) &&
              selectionVisible &&
              (['from', 'to'] as const).map((edge) => {
                const isStart = edge === 'from';
                const value = isStart ? shownSelection.fromMs : shownSelection.toMs;
                return (
                  <button
                    key={edge}
                    className={`selection-edge ${edge}`}
                    data-edge={edge}
                    hidden={isStart ? selectionLeft < 0 : selectionRight > 100}
                    style={{
                      left: (isStart ? startHit : endHit) - startPx,
                      width: SELECTION_HIT_SIZE,
                    }}
                    role="slider"
                    tabIndex={selectionInView ? 0 : -1}
                    aria-label={isStart ? tr('选区起点') : tr('选区终点')}
                    aria-valuemin={isStart ? limits.fromMs : shownSelection.fromMs + 1}
                    aria-valuemax={isStart ? shownSelection.toMs - 1 : limits.toMs}
                    aria-valuenow={value}
                    aria-valuetext={`${dayLabel(value)} ${clockLabel(value)}`}
                    onKeyDown={(event) => {
                      if (event.altKey || event.ctrlKey || event.metaKey) return;
                      const subject = subjects[selectedIndex];
                      if (draft?.keyboardOrigin && ['Escape', 'Enter'].includes(event.key)) {
                        event.preventDefault();
                        event.stopPropagation();
                        if (event.repeat) return;
                        onDraft(null);
                        const origin = draft.keyboardOrigin.isConnected
                          ? draft.keyboardOrigin
                          : event.currentTarget.closest<HTMLElement>('.track-table-scroll');
                        origin?.focus({ preventScroll: true });
                        if (event.key === 'Enter') onCommit(subject, shownSelection);
                        return;
                      }
                      const min = isStart ? limits.fromMs : shownSelection.fromMs + 1;
                      const max = isStart ? shownSelection.toMs - 1 : limits.toMs;
                      const step = event.shiftKey ? 60000 : 1000;
                      const keys: Record<string, number> = {
                        ArrowLeft: value - step,
                        ArrowRight: value + step,
                        ArrowDown: value - step,
                        ArrowUp: value + step,
                        Home: min,
                        End: max,
                        PageDown: value - 3600000,
                        PageUp: value + 3600000,
                      };
                      if (!Object.hasOwn(keys, event.key)) return;
                      event.preventDefault();
                      event.stopPropagation();
                      const target = keys[event.key];
                      const shifted =
                        event.key === 'Home' || event.key === 'End'
                          ? scale.restore(scale.coordinate(target), isStart ? 'later' : 'earlier')
                          : scale.shift(value, target - value);
                      const next = Math.max(min, Math.min(max, shifted));
                      if (next === value) return;
                      const range = { ...shownSelection, [isStart ? 'fromMs' : 'toMs']: next };
                      if (draft?.keyboardOrigin) onDraft({ ...draft, range });
                      else onCommit(subject, range);
                    }}
                  />
                );
              })}
          </div>
        </div>
      </div>
    </div>
  );
});
function TrackPlayhead({
  clock,
  scale,
  widthPx,
}: {
  clock: PlaybackClock;
  scale: TimelineScale;
  widthPx: number;
}): JSX.Element | null {
  // A day-wide rail only changes when playback crosses a screen pixel.
  const pixel = () => {
    const at = clock.snapshot();
    if (at === null || scale.duration <= 0 || scale.hidden(at)) return null;
    const position = scale.position(at);
    return position >= 0 && position <= 1 ? Math.round(position * widthPx) : null;
  };
  const x = useSyncExternalStore(clock.subscribe, pixel, pixel);
  return x === null ? null : (
    <i
      className="track-playhead"
      aria-hidden="true"
      style={{ left: `clamp(1px, ${x}px, calc(100% - 1px))` }}
    />
  );
}
const TrackRow = memo(function TrackRow({
  subject,
  rowNumber,
  data,
  sweepId,
  playbackClock,
  trackState,
  selected,
  coverRevision,
  presentationView,
  revealDelayMs,
  priority,
  widthPx,
  fromMs,
  toMs,
  scale,
  onChoose,
  onRecordingChange,
  onUnfollow,
}: {
  subject: Subject;
  rowNumber: number;
  data: TrackData | undefined;
  sweepId: string;
  playbackClock?: PlaybackClock;
  trackState: 'ready' | 'idle' | 'failed' | 'loading';
  selected: boolean;
  coverRevision: number;
  presentationView: string;
  revealDelayMs: number;
  priority: 'visible' | 'prefetch';
  widthPx: number;
  fromMs: number;
  toMs: number;
  scale: TimelineScale;
  onChoose: (subject: Subject, utc?: number) => void;
  onRecordingChange: (subject: Subject, record: boolean) => Promise<void>;
  onUnfollow?: (subject: Subject) => Promise<void>;
}) {
  useTranslation();
  const covered = data
    ? Math.max(
        0,
        scale.position(Math.min(toMs, data.coverage.toMs)) -
          scale.position(Math.max(fromMs, data.coverage.fromMs)),
      )
    : 0;
  const unknown =
    data?.pendingRanges?.reduce(
      (sum, r) =>
        sum +
        Math.max(
          0,
          scale.position(Math.min(toMs, r.toMs)) - scale.position(Math.max(fromMs, r.fromMs)),
        ),
      0,
    ) ?? 0;
  const { group, orderStatus } = subjectDirectory(subject);
  const archived = group === 'ARCHIVED';
  const status = archived ? 'archived' : orderStatus.toLowerCase();
  const canUnfollow = archived
    ? subject.archiveReason === 'account_disabled'
    : subject.archiveReason === undefined;
  return (
    <div className={`track-row${selected ? ' selected' : ''}`} data-subject-id={subject.id}>
      <div className={`track-label status-cell-${status}`}>
        <div className="directory-row-index">
          {archived ? (
            <DirectoryRowNumber number={rowNumber} />
          ) : (
            <RecordingMode
              rowNumber={rowNumber}
              value={subject.autoRecord}
              captureState={subject.captureState}
              providerStatus={subject.providerStatus}
              label={tr('{{v0}} 是否录制', { v0: subject.handle })}
              onChange={(record) => onRecordingChange(subject, record)}
            />
          )}
          {onUnfollow && subject.unfollowBinding && canUnfollow && (
            <UnfollowButton handle={subject.handle} onUnfollow={() => onUnfollow(subject)} />
          )}
        </div>
        <div className="track-cover-cell">
          <SubjectPreview
            subject={subject}
            coverRevision={coverRevision}
            priority={priority}
            selected={selected}
            onChoose={onChoose}
          />
        </div>
      </div>
      <div
        aria-busy={priority === 'visible' && (trackState === 'idle' || trackState === 'loading')}
        className="track-lane"
        data-track-state={trackState}
        data-track-painted={covered > unknown + 1e-12}
        style={
          data ? ({ '--track-reveal-delay': `${revealDelayMs}ms` } as CSSProperties) : undefined
        }
        role="group"
        tabIndex={0}
        aria-keyshortcuts="Enter"
        aria-label={tr('{{v0}} 录制时间线', { v0: subject.handle })}
        data-from={fromMs}
        data-to={toMs}
      >
        <div className="timeline-scene">
          {/* Only the opacity layer restarts on view changes. The scene keeps its pan clock. */}
          {data ? (
            <TimelineBands
              key={presentationView}
              widthPx={widthPx}
              overscanMs={DAY_MS}
              data={data}
              fromMs={fromMs}
              toMs={toMs}
              scale={scale}
            />
          ) : (
            <TimelineRails />
          )}
          {trackState === 'loading' && (
            <TrackLoading
              sweepId={sweepId}
              pendingRanges={data?.pendingRanges}
              cached={data?.coverage}
              scale={scale}
            />
          )}
          {playbackClock && <TrackPlayhead clock={playbackClock} scale={scale} widthPx={widthPx} />}
        </div>
        {trackState === 'failed' && <small className="track-placeholder">{tr('读取失败')}</small>}
      </div>
    </div>
  );
});
export function TrackBoard({
  subjects,
  filterKey = '',
  selectedId,
  playbackClock,
  fromMs,
  toMs,
  selection,
  timelineStartMs,
  nowMs,
  calendar = fullCalendar,
  account,
  filters,
  onOpenMonitor,
  onChoose,
  onRangeChoose,
  onAnchor,
  onViewChange,
  onMove,
  onRecordingChange,
  onUnfollow,
  reveal,
  restorePosition,
  onPosition,
}: {
  restorePosition?: ListPosition | null;
  onPosition?: (position: ListPosition) => void;
  reveal?: { id: string; token: number } | null;
  subjects: Subject[];
  filterKey?: string;
  selectedId: string | null;
  playbackClock?: PlaybackClock;
  fromMs: number;
  toMs: number;
  selection: ViewWindow;
  timelineStartMs: number;
  nowMs: number;
  calendar?: ArchiveCalendar;
  onChoose: (subject: Subject, utc?: number, range?: ViewWindow) => void;
  onRangeChoose: (
    subject: Subject,
    range: ViewWindow,
    signal: AbortSignal,
  ) => Promise<ViewWindow | null>;
  onAnchor: (anchor: RowAnchor | null) => void;
  onViewChange: (window: ViewWindow) => void;
  onMove: (direction: -1 | 1) => void;
  account?: ReactNode;
  filters?: ReactNode;
  onOpenMonitor?: () => void;
  onRecordingChange: (subject: Subject, record: boolean) => Promise<void>;
  onUnfollow?: (subject: Subject) => Promise<void>;
}): JSX.Element {
  const scale = useMemo(() => calendar.scale(fromMs, toMs), [calendar, fromMs, toMs]);
  const [viewport, setViewport] = useState({ top: 0, height: 500 });
  const [scrolling, setScrolling] = useState(false);
  const scrollPace = useRef({
    active: false,
    lastAt: -Infinity,
    settle: undefined as number | undefined,
  });
  const mountedRows = useRef({ start: 0, end: 0 });
  // Native scrolling owns pixels; React only needs changes to the visible row set.
  const nativeViewport = useRef(viewport);
  const [rulerWidth, setRulerWidth] = useState(600);
  const [drag, setDrag] = useState<TrackGesture | null>(null);
  const gesture = useRef<TrackGestureSession | null>(null);
  const draft = useRef<SelectionDraft | null>(null);
  const overlay = useRef<SelectionOverlayHandle | null>(null);
  const setDraft = (value: SelectionDraft | null): void => {
    draft.current = value;
    overlay.current?.update(value);
  };
  const commitRequest = useRef<AbortController | null>(null);
  const hoverPreview = useRef<TimelineHoverHandle | null>(null);
  useEffect(() => {
    hoverPreview.current?.show(null);
  }, [fromMs, toMs, filterKey]);
  const selectionGeneration = useRef(0);
  const selectionFrame = useRef<number | undefined>();
  const pendingUpdate = useRef<(() => void) | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const board = useRef<HTMLElement | null>(null);
  const previousView = useRef({ fromMs, toMs, calendar });
  const animations = useRef<Animation[]>([]);
  const headerViewport = useRef<HTMLDivElement | null>(null);
  const scrollDirection = useRef(1);
  useLayoutEffect(() => {
    const old = previousView.current;
    const lo = Math.min(old.fromMs, fromMs),
      hi = Math.max(old.toMs, toMs);
    const ratio =
      old.calendar === calendar && calendar.scale(lo, hi).duration === hi - lo
        ? viewPanRatio(old, { fromMs, toMs })
        : 0;
    previousView.current = { fromMs, toMs, calendar };
    const nodes = Array.from(board.current?.querySelectorAll<HTMLElement>(PAN_LAYERS) ?? []);
    const width = board.current?.querySelector('.track-lane')?.clientWidth ?? rulerWidth;
    animations.current = panTimeline(nodes, ratio * width, animations.current);
  }, [fromMs, toMs, calendar]);
  useEffect(() => () => animations.current.forEach((animation) => animation.cancel()), []);
  useEffect(() => () => window.clearTimeout(scrollPace.current.settle), []);

  const [coverRevision, setCoverRevision] = useState(0);
  const viewRef = useRef({ fromMs, toMs });
  viewRef.current = { fromMs, toMs };
  const subjectsRef = useRef(subjects);
  subjectsRef.current = subjects;
  const rowActions = useRef({ onChoose, onRecordingChange, onUnfollow });
  rowActions.current = { onChoose, onRecordingChange, onUnfollow };
  const chooseRow = useRef((subject: Subject, utc?: number) =>
    rowActions.current.onChoose(subject, utc),
  ).current;
  const recordRow = useRef((subject: Subject, record: boolean) =>
    rowActions.current.onRecordingChange(subject, record),
  ).current;
  const unfollowRow = useRef(
    (subject: Subject) => rowActions.current.onUnfollow?.(subject) ?? Promise.resolve(),
  ).current;
  const subjectIds = useMemo(() => subjects.map((subject) => subject.id), [subjects]);
  const ids = useMemo(() => subjectIds.join('|'), [subjectIds]);
  const previousRows = useRef({ ids: subjectIds, filterKey });
  const handledReveal = useRef(0);
  const restoredPosition = useRef(false);
  const restoringPosition = !restoredPosition.current && restorePosition && subjects.length > 0;
  const revealViewport =
    reveal && reveal.token !== handledReveal.current
      ? revealRowViewport(subjectIds, reveal.id, viewport.height)
      : null;
  const rowTop =
    revealViewport ??
    (restoringPosition ? restoreRowViewport(subjectIds, restorePosition, viewport.height) : null) ??
    reconcileRowViewport(
      previousRows.current.ids,
      subjectIds,
      nativeViewport.current.top,
      viewport.height,
      previousRows.current.filterKey !== filterKey,
    );
  // Render the anchored virtual range before restoring native scroll, so React never
  // briefly shrinks the spacer extent and lets the browser clamp the old offset.
  const relocatingRows = rowTop !== nativeViewport.current.top;
  useLayoutEffect(() => {
    previousRows.current = { ids: subjectIds, filterKey };
    if (relocatingRows) {
      // A held vertical drag uses its original scroll offset on every move.
      // Advance that origin too, otherwise its next event would undo the anchor.
      gesture.current?.compensateScroll(rowTop - nativeViewport.current.top);
      nativeViewport.current = { ...nativeViewport.current, top: rowTop };
      setViewport((current) => ({ ...current, top: rowTop }));
      if (scroller.current) scroller.current.scrollTop = rowTop;
    }
    if (restoringPosition) restoredPosition.current = true;
    // The compositor can already have scrolled ahead of the latest scroll event.
    // Only explicit restoration/reordering may write a pixel offset back to it.
    const nativeTop = scroller.current?.scrollTop ?? rowTop;
    const topSubject = subjects[Math.floor(nativeTop / SUBJECT_ROW_HEIGHT)];
    if (topSubject)
      onPosition?.({
        id: topSubject.id,
        offset: Math.round(nativeTop % SUBJECT_ROW_HEIGHT),
      });
    if (revealViewport !== null && reveal) {
      handledReveal.current = reveal.token;
      const target = scroller.current?.querySelector<HTMLButtonElement>(
        `[data-subject-id="${CSS.escape(reveal.id)}"] .subject-preview`,
      );
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const row = target?.closest<HTMLElement>('.track-row');
      if (row) indicateRow(row);
    }
  }, [ids, filterKey, rowTop, viewport.top, reveal?.token]);
  useLayoutEffect(() => {
    const element = scroller.current,
      header = headerViewport.current;
    if (!element || !header) return;
    const measure = (): void => {
      const height = element.clientHeight;
      element.style.setProperty('--track-viewport-height', `${height}px`);
      // Controls use the gutter too; only the ruler excludes it to stay aligned with rows.
      header.style.setProperty(
        '--track-scrollbar-width',
        `${element.offsetWidth - element.clientWidth}px`,
      );
      nativeViewport.current = { top: element.scrollTop, height };
      setViewport((previous) => (previous.height === height ? previous : { ...previous, height }));
      const width = header.querySelector('.timeline-ruler')?.clientWidth ?? 600;
      setRulerWidth(width);
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  const count = subjects.length;
  const { start, end } = virtualRows(
    count,
    rowTop,
    viewport.height,
    scrolling ? scrollDirection.current * 4 : 0,
  );
  useRowMotion(
    scroller,
    subjectIds,
    ids,
    `${fromMs}:${toMs}:${reveal?.token ?? 0}:${selectedId}`,
    rowTop,
    viewport.height,
    rulerWidth,
    start,
    end,
    selectedId,
  );
  useLayoutEffect(() => {
    mountedRows.current = { start, end };
    if (!animations.current.length) return;
    const nodes = Array.from(board.current?.querySelectorAll<HTMLElement>(PAN_LAYERS) ?? []);
    animations.current = joinTimelinePan(nodes, animations.current);
  }, [start, end, ids]);
  const visibleStart = Math.floor(rowTop / SUBJECT_ROW_HEIGHT),
    visibleEnd = Math.ceil((rowTop + viewport.height) / SUBJECT_ROW_HEIGHT);
  const visibleIds = useMemo(
    () => subjectIds.slice(visibleStart, visibleEnd),
    [subjectIds, visibleStart, visibleEnd],
  );

  // The calendar includes today's remaining empty hours. Keep its full range:
  // clipping only the right edge to now can invert an upcoming date.
  const { fromMs: queryFrom, toMs: queryTo } = aggregateWindow({ fromMs, toMs }, 5000);
  const days = calendar.visibleSpan(fromMs, toMs) / DAY_MS;
  const buckets = directoryBucketCount(scale.duration, days);
  const sweepId = useId();
  const trackPlan = {
    stepMs: directoryStepMs(days),
    visible: visibleIds,
    fromMs: queryFrom,
    toMs: queryTo,
    buckets,
    paused: scrolling,
  };
  const trackData = useTrackData(trackPlan);
  const presentationView = `${filterKey}:${fromMs}:${toMs}`;
  const presentation = useTrackPresentation(trackData, presentationView, trackPlan);
  useSyncClock(
    () => {
      if (!scrollPace.current.active) setCoverRevision((n) => n + 1);
    },
    true,
    liveCoverRefreshMs,
  );
  const rows = subjects.slice(start, end);
  const targetAt = (box: DOMRect, clientX: number): number => {
    return Math.round(
      scale.at(Math.max(0, Math.min(1, (clientX - box.left) / Math.max(1, box.width)))),
    );
  };
  const cancelGesture = (keepDraft = false): void => {
    window.cancelAnimationFrame(selectionFrame.current ?? 0);
    selectionFrame.current = undefined;
    pendingUpdate.current = null;
    const selecting = gesture.current?.selecting;
    gesture.current?.cancel();
    gesture.current = null;
    setDrag(null);
    if (selecting && !keepDraft) setDraft(null);
  };
  useLayoutEffect(() => {
    cancelGesture(true);
    commitRequest.current?.abort();
    commitRequest.current = null;
    setDraft(null);
  }, [selectedId]);
  useLayoutEffect(() => {
    if (draft.current?.keyboardOrigin) setDraft(null);
  }, [fromMs, toMs, filterKey]);
  useLayoutEffect(() => {
    if (gesture.current) cancelGesture();
    hoverPreview.current?.show(null);
  }, [calendar]);
  useEffect(
    () => () => {
      window.cancelAnimationFrame(selectionFrame.current ?? 0);
      commitRequest.current?.abort();
    },
    [],
  );
  const updateAnchor = (root: HTMLDivElement | null, top: number): void => {
    if (!root || !selectedId) {
      onAnchor(null);
      return;
    }
    const box = root.getBoundingClientRect(),
      index = subjects.findIndex((subject) => subject.id === selectedId);
    const y = box.top + index * SUBJECT_ROW_HEIGHT + SUBJECT_ROW_HEIGHT / 2 - top;
    onAnchor({
      subjectId: selectedId,
      y: Math.max(box.top + 7, Math.min(box.top + root.clientHeight - 7, y)),
      offscreen:
        index < 0
          ? 'filtered'
          : y < box.top
            ? 'above'
            : y > box.top + root.clientHeight
              ? 'below'
              : null,
    });
  };
  useLayoutEffect(() => {
    updateAnchor(scroller.current, rowTop);
  }, [selectedId, ids, rowTop, onAnchor]);
  const commitRange = (subject: Subject, range: ViewWindow): void => {
    commitRequest.current?.abort();
    const controller = new AbortController();
    commitRequest.current = controller;
    selectionGeneration.current++;
    const row = trackData.get(subject.id, fromMs, toMs);
    const unpublished = row?.pendingRanges?.some(
      (r) => r.fromMs < range.toMs && r.toMs > range.fromMs,
    );
    const preview = snapCoverageRange(range, unpublished ? undefined : row?.coverage);
    setDraft(preview ? { id: subject.id, range: preview } : null);
    // Cached coverage previews the release immediately; the archive may have
    // committed fresh media since that cache was read, including into an empty window.
    void onRangeChoose(subject, range, controller.signal)
      .then(() => {
        if (controller.signal.aborted || commitRequest.current !== controller) return;
        setDraft(null);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && commitRequest.current === controller) {
          console.warn('Timeline selection unavailable', error);
          setDraft(null);
        }
      });
  };
  return (
    <section
      ref={board}
      className="track-board aligned-track-board"
      style={{ '--subject-row-height': `${SUBJECT_ROW_HEIGHT}px` } as CSSProperties}
      aria-label={tr('主播与录制时间线对照表')}
    >
      {!scrolling &&
        visibleIds.some((id) => {
          const t = presentation.rows.get(id);
          return (
            !presentation.failures.has(id) &&
            (!t || t.partial === true || !!t.data.pendingRanges?.length)
          );
        }) && <TrackSweep id={sweepId} />}
      <TimelineHoverPreview ref={hoverPreview} />
      <div className="track-header-viewport" ref={headerViewport}>
        <div className="arrangement-controls">
          <div className="directory">{account}</div>
          <TimeRangeControl
            fromMs={fromMs}
            toMs={toMs}
            timelineStartMs={timelineStartMs}
            nowMs={nowMs}
            calendar={calendar}
            filters={filters}
            actions={
              onOpenMonitor && (
                <button
                  type="button"
                  className="monitor-wall-trigger"
                  aria-label={tr('监控墙')}
                  title={tr('监控墙')}
                  onClick={onOpenMonitor}
                >
                  <Icon name="monitor-wall" />
                  <span>{tr('监控墙')}</span>
                </button>
              )
            }
            onChange={onViewChange}
            onMove={onMove}
          />
        </div>
      </div>
      <div
        className="track-table-scroll"
        ref={scroller}
        tabIndex={-1}
        data-gesture={drag ?? ''}
        data-scrolling={scrolling}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || gesture.current) return;
          hoverPreview.current?.show(null);
          const target = event.target as Element,
            overlay = target.closest('.range-selection'),
            lane = target.closest<HTMLElement>('.track-lane'),
            preview = target.closest('.subject-preview');
          if (!lane && !preview && !overlay) return;
          const id = overlay
            ? (draft.current?.id ?? selectedId)
            : target.closest<HTMLElement>('.track-row')?.dataset.subjectId;
          const ruler = headerViewport.current?.querySelector<HTMLElement>(
            '.time-range-control .timeline-ruler',
          );
          if (!id || !ruler) return;
          const currentSelection = draft.current?.keyboardOrigin ? draft.current.range : selection;
          const nativeScroll = event.pointerType === 'touch' || event.pointerType === 'pen';
          if (!nativeScroll) {
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
          }
          const edge = target.closest<HTMLElement>('[data-edge]')?.dataset.edge ?? null;
          const box = ruler.getBoundingClientRect();
          const at =
            edge === 'from'
              ? currentSelection.fromMs
              : edge === 'to'
                ? currentSelection.toMs
                : targetAt(box, event.clientX);
          const currentWindow = { fromMs, toMs };
          gesture.current = new TrackGestureSession({
            id,
            preview: !!preview,
            x: event.clientX,
            y: event.clientY,
            at,
            width: box.width,
            scrollTop: event.currentTarget.scrollTop,
            nativeScroll,
            window: currentWindow,
            scale,
            selection: currentSelection,
            edge,
            timelineStartMs,
          });
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const current = gesture.current;
          if (!current) {
            if (event.pointerType === 'touch') return;
            const target = event.target as Element;
            const handle = target.closest<HTMLElement>('.range-selection');
            const id =
              handle?.dataset.selectedSubject ??
              target.closest<HTMLElement>('.track-row')?.dataset.subjectId;
            const lane =
              handle && id
                ? event.currentTarget.querySelector<HTMLElement>(
                    `.track-row[data-subject-id="${CSS.escape(id)}"] .track-lane`,
                  )
                : target.closest<HTMLElement>('.track-lane');
            const coverage = id && lane ? trackData.get(id, fromMs, toMs)?.coverage : undefined;
            if (!lane || !id || !coverage?.buckets.length || scale.duration <= 0) {
              hoverPreview.current?.show(null);
              return;
            }
            const track = lane.getBoundingClientRect();
            const at = hoverMediaTime(
              coverage.buckets,
              targetAt(track, event.clientX),
              scale.duration / Math.max(1, track.width),
            );
            const recording =
              at === null ? null : lane.querySelector('.recording-line')?.getBoundingClientRect();
            if (
              at === null ||
              !recording ||
              event.clientY < recording.top ||
              event.clientY >= recording.bottom
            ) {
              hoverPreview.current?.show(null);
              return;
            }
            const viewport = event.currentTarget.getBoundingClientRect();
            hoverPreview.current?.show({
              id,
              at,
              revision: coverage.revision,
              x: event.clientX,
              y: event.clientY,
              bounds: {
                left: Math.max(8, track.left, viewport.left),
                right: Math.min(window.innerWidth - 8, track.right, viewport.right),
                top: Math.max(0, recording.top, viewport.top),
                bottom: Math.min(window.innerHeight, recording.bottom, viewport.bottom),
              },
            });
            return;
          }
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const previousMode = current.mode;
          const motion = current.move(event.clientX, event.clientY, Date.now());
          if (motion.kind === 'idle') return;
          if (!previousMode) setDrag(motion.kind);
          if (motion.kind === 'scroll') {
            event.currentTarget.scrollTop = motion.top;
            return;
          }
          if (!previousMode) commitRequest.current?.abort();
          // Track the pointer throughout the drag; snap or discard only on release.
          pendingUpdate.current = () => {
            const range = motion.range;
            setDraft(range ? { id: current.id, range } : null);
          };
          selectionFrame.current ??= window.requestAnimationFrame(() => {
            selectionFrame.current = undefined;
            pendingUpdate.current?.();
            pendingUpdate.current = null;
          });
        }}
        onPointerUp={(event) => {
          const current = gesture.current;
          if (!current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const subject = subjectsRef.current.find((item) => item.id === current.id);
          const result = current.finish(event.clientX, Date.now());
          const select = result.kind === 'selection' && !!subject;
          cancelGesture(!!select);
          if (result.kind === 'selection' && subject) commitRange(subject, result.range);
          else if (result.kind === 'choose' && subject) {
            commitRequest.current?.abort();
            setDraft(null);
            onChoose(subject);
          }
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => cancelGesture()}
        onPointerLeave={() => hoverPreview.current?.show(null)}
        onLostPointerCapture={() => {
          if (gesture.current) cancelGesture();
        }}
        onAuxClick={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            !event.repeat &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            const lane = event.target as HTMLElement;
            if (!lane.matches('.track-lane')) return;
            const id = lane.closest<HTMLElement>('[data-subject-id]')?.dataset.subjectId;
            const range = {
              fromMs: Math.max(fromMs, timelineStartMs),
              toMs: Math.min(toMs, nowMs),
            };
            if (!id || range.fromMs >= range.toMs) return;
            event.preventDefault();
            event.stopPropagation();
            cancelGesture();
            commitRequest.current?.abort();
            hoverPreview.current?.show(null);
            flushSync(() => setDraft({ id, range, keyboardOrigin: lane }));
            event.currentTarget
              .querySelector<HTMLElement>('.selection-edge.from')
              ?.focus({ preventScroll: true });
          }
          if (event.key === 'Escape') {
            commitRequest.current?.abort();
            cancelGesture(true);
            setDraft(null);
          }
        }}
        onScroll={(event) => {
          hoverPreview.current?.show(null);
          const previousViewport = nativeViewport.current;
          const next = {
            top: event.currentTarget.scrollTop,
            height: event.currentTarget.clientHeight,
          };
          const first = Math.floor(next.top / SUBJECT_ROW_HEIGHT);
          const last = Math.ceil((next.top + next.height) / SUBJECT_ROW_HEIGHT);
          const delta = next.top - previousViewport.top;
          const pace = scrollPace.current;
          const at = performance.now();
          const distance = Math.abs(delta);
          const elapsed = Math.max(8, at - pace.lastAt);
          if (delta) pace.lastAt = at;
          // A gentle one-row reveal can start immediately. A jump or a stream
          // of fast compositor frames should admit only its final viewport.
          const fast =
            distance >= SUBJECT_ROW_HEIGHT * 0.6 ||
            (elapsed < SCROLL_SETTLE_MS && distance / elapsed >= SUBJECT_ROW_HEIGHT / 100);
          const moving = delta !== 0 && (pace.active || fast);
          const enteringScroll = moving && !pace.active;
          if (moving) {
            scrollDirection.current = Math.sign(delta);
            if (enteringScroll) trackData.pause();
            pace.active = true;
            window.clearTimeout(pace.settle);
            pace.settle = window.setTimeout(() => {
              pace.active = false;
              setScrolling(false);
            }, SCROLL_SETTLE_MS);
          }
          const topSubject =
            subjects[Math.floor(event.currentTarget.scrollTop / SUBJECT_ROW_HEIGHT)];
          if (topSubject)
            onPosition?.({
              id: topSubject.id,
              offset: Math.round(event.currentTarget.scrollTop % SUBJECT_ROW_HEIGHT),
            });
          nativeViewport.current = next;
          updateAnchor(event.currentTarget, next.top);
          const commitViewport = (): void => {
            if (enteringScroll) setScrolling(true);
            setViewport((previous) =>
              previous.height === next.height &&
              Math.floor(previous.top / SUBJECT_ROW_HEIGHT) === first &&
              Math.ceil((previous.top + previous.height) / SUBJECT_ROW_HEIGHT) === last
                ? previous
                : next,
            );
          };
          // A scrollbar jump can skip all overscan. Commit the cheap row shells
          // before the next paint, while ordinary scroll stays on React's normal lane.
          if (
            count &&
            (first < mountedRows.current.start || Math.min(last, count) > mountedRows.current.end)
          )
            flushSync(commitViewport);
          else commitViewport();
        }}
      >
        <div className="track-table">
          <TrackGrid fromMs={fromMs} toMs={toMs} nowMs={nowMs} scale={scale} />
          <SelectionOverlay
            ref={overlay}
            subjects={subjects}
            selectedId={selectedId}
            selection={selection}
            fromMs={fromMs}
            toMs={toMs}
            scale={scale}
            count={count}
            widthPx={rulerWidth}
            timelineStartMs={timelineStartMs}
            nowMs={nowMs}
            onCommit={commitRange}
            onDraft={setDraft}
            selectionGeneration={selectionGeneration.current}
          />
          <div
            className="track-spacer"
            aria-hidden="true"
            style={{ height: start * SUBJECT_ROW_HEIGHT }}
          />
          {rows.map((subject, index) => {
            const rowIndex = start + index;
            const visible = rowIndex >= visibleStart && rowIndex < visibleEnd;
            const track = presentation.rows.get(subject.id);
            return (
              <TrackRow
                key={subject.id}
                subject={subject}
                rowNumber={rowIndex + 1}
                data={track?.data}
                sweepId={sweepId}
                trackState={
                  track && !track.partial && !track.data.pendingRanges?.length
                    ? 'ready'
                    : !visible || scrolling
                      ? 'idle'
                      : presentation.failures.has(subject.id)
                        ? 'failed'
                        : 'loading'
                }
                selected={subject.id === selectedId}
                playbackClock={visible && subject.id === selectedId ? playbackClock : undefined}
                coverRevision={coverRevision}
                presentationView={presentationView}
                revealDelayMs={track?.delayMs ?? 0}
                widthPx={rulerWidth}
                priority={visible ? 'visible' : 'prefetch'}
                fromMs={fromMs}
                toMs={toMs}
                scale={scale}
                onChoose={chooseRow}
                onRecordingChange={recordRow}
                onUnfollow={onUnfollow ? unfollowRow : undefined}
              />
            );
          })}
          <div
            className="track-spacer"
            aria-hidden="true"
            style={{ height: Math.max(0, count - end) * SUBJECT_ROW_HEIGHT }}
          />
          {!subjects.length && <div className="track-empty">{tr('没有匹配的主播')}</div>}
        </div>
      </div>
    </section>
  );
}
