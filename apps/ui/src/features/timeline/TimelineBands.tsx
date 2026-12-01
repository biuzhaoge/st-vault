import { useReducedMotion } from '../../design/use-reduced-motion';
import { tr } from '../../shared/lib/i18n';
import type { PublicStatus } from '@st-vault/api-schema';
import { statusBands } from './status-bands';
import type { TrackData } from './track-data';
export type { TrackData } from './track-data';
import { coverageBands, coverageGeometry, coverageSurface, coverageTones } from './coverage-bands';
import { formatDateTime } from './timeline';
import { fullCalendar, type TimelineScale } from './archive-calendar';
import type { ViewWindow } from './range-control';
import './timeline.css';
import { memo, useEffect, useId, useMemo, useRef, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { useLayoutMotion } from '../../design/use-layout-motion';
import {
  useDeletionProjections,
  pendingProjection,
  projectionRanges,
  subtractRanges,
} from '../../shared/lib/deletion-projection';
const STATUS_NAMES: Record<PublicStatus, string> = {
  PUBLIC: '公开直播',
  PRIVATE: '私密',
  OFFLINE: '离线',
  UNKNOWN: '未知',
};
/** Every visible gap samples the same animated coordinates, including disjoint gaps. */
export function TrackSweep({ id }: { id: string }) {
  const paint = useRef<SVGLinearGradientElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    const gradient = paint.current;
    if (!gradient || reduced) return;
    // Cross-SVG paint servers may suspend SMIL when their definition has no painted
    // area. Advance one shared gradient, only while visible unknown intervals exist.
    const origin = performance.now();
    let frame = 0,
      previous = -Infinity;
    const advance = (now: number) => {
      if (now - previous >= 32) {
        gradient.setAttribute(
          'gradientTransform',
          `translate(${(((now - origin) % 1350) / 1350) * 145} 0)`,
        );
        previous = now;
      }
      frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [reduced]);
  return (
    <svg width="1" height="1" aria-hidden="true" className="track-sweep-definition">
      <defs>
        <linearGradient
          ref={paint}
          gradientTransform="translate(0 0)"
          id={id}
          gradientUnits="userSpaceOnUse"
          x1="-45"
          x2="0"
          y1="0"
          y2="0"
        >
          <stop offset="0" stopColor="white" stopOpacity="0" />
          <stop offset=".5" stopColor="white" stopOpacity=".24" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
      </defs>
    </svg>
  );
}
export function TrackLoading({
  cached,
  pendingRanges,
  scale,
  sweepId,
}: {
  cached?: ViewWindow;
  pendingRanges?: ViewWindow[];
  scale: TimelineScale;
  sweepId: string;
}) {
  const gaps = cached
    ? [
        [0, Math.min(1, scale.position(cached.fromMs))],
        ...(pendingRanges ?? []).map((r) => [
          Math.max(0, scale.position(r.fromMs)),
          Math.min(1, scale.position(r.toMs)),
        ]),
        [Math.max(0, scale.position(cached.toMs)), 1],
      ].filter(([lo, hi]) => hi > lo)
    : [[0, 1]];
  if (!gaps.length) return null;
  return (
    <svg
      aria-hidden="true"
      className="track-loading-surface"
      viewBox="0 0 100 1"
      preserveAspectRatio="none"
    >
      {gaps.map(([lo, hi]) => (
        <rect
          key={lo}
          x={100 * lo}
          width={100 * (hi - lo)}
          height="1"
          className="track-loading"
          fill={`url(#${sweepId})`}
        />
      ))}
    </svg>
  );
}
export function TimelineRails({
  status,
  recording,
  root,
}: {
  status?: ReactNode;
  recording?: ReactNode;
  root?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div ref={root} className="timeline-content">
      <div className="status-line" aria-label={tr('主播状态线')}>
        {status}
      </div>
      <div className="recording-line" aria-label={tr('录像覆盖线')}>
        {recording}
      </div>
    </div>
  );
}
export const TimelineBands = memo(function TimelineBands({
  data,
  fromMs,
  toMs,
  overscanMs = 0,
  animateWindow = false,
  widthPx = 0,
  nowMs = Date.now(),
  scale: suppliedScale,
}: {
  data?: TrackData;
  fromMs: number;
  toMs: number;
  overscanMs?: number;
  animateWindow?: boolean;
  widthPx?: number;
  nowMs?: number;
  scale?: TimelineScale;
}): JSX.Element {
  useTranslation();
  const sheenId = useId();
  const root = useRef<HTMLDivElement>(null);
  const deletions = useDeletionProjections(data?.coverage.subjectId ?? null);
  const holes = useMemo(
    () =>
      deletions
        .filter((entry) =>
          pendingProjection(entry, data?.coverage.subjectId, data?.coverage.revision),
        )
        .flatMap((entry) => {
          const ranges = projectionRanges(entry, data?.coverage.protectedSpans);
          const published = data?.coverage.revisionSpans?.filter(
            (span) => !pendingProjection(entry, data.coverage.subjectId, span.revision),
          );
          return published?.length ? subtractRanges(ranges, published) : ranges;
        }),
    [deletions, data],
  );
  const scale = useMemo(
    () => suppliedScale ?? fullCalendar.scale(fromMs, toMs),
    [suppliedScale, fromMs, toMs],
  );
  const position = (at: number): string => `${100 * scale.position(at)}%`;
  const clips = useMemo(
    () =>
      subtractRanges(
        coverageBands(
          data?.coverage.buckets ?? [],
          fromMs - overscanMs,
          toMs + overscanMs,
          widthPx > 0 ? scale.duration / widthPx : 0,
        ),
        holes,
      ).map((band) => ({ ...band, key: band.fromMs })),
    [data?.coverage.buckets, fromMs, toMs, overscanMs, scale.duration, widthPx, holes],
  );
  const now = nowMs,
    bands = data?.bands.flatMap((band) => {
      if (scale.coordinate(Math.min(now, band.toMs)) <= scale.coordinate(band.fromMs)) return [];
      if (band.toMs <= now) return [band];
      // The API counts future status time as UNKNOWN. Remove that time before
      // choosing the visible status and tooltip, keeping historical unknowns.
      return statusBands(
        [
          {
            ...band,
            toMs: now,
            durationsMs: {
              ...band.durationsMs,
              UNKNOWN: Math.max(0, band.durationsMs.UNKNOWN - (band.toMs - now)),
            },
          },
        ],
        band.mixedLive,
      );
    });
  const surfaces = useMemo(
    () =>
      coverageTones(
        clips,
        data?.coverage.seenSpans ?? [],
        data?.coverage.unreadSpans,
        data?.coverage.favoriteSpans,
      ).map(({ tone, bands }) => ({
        tone,
        surface: coverageSurface(
          bands
            .map((band) => ({
              ...band,
              fromMs: scale.coordinate(band.fromMs),
              toMs: scale.coordinate(band.toMs),
            }))
            .filter((band) => band.toMs > band.fromMs),
          0,
          scale.duration,
          widthPx || 600,
        ),
      })),
    [
      clips,
      scale,
      widthPx,
      data?.coverage.seenSpans,
      data?.coverage.unreadSpans,
      data?.coverage.favoriteSpans,
    ],
  );
  // Geometry owns motion: a new response/revision with identical pixels must not
  // cancel and recapture every coverage element during a background refresh.
  const geometry = JSON.stringify([
    fromMs,
    toMs,
    widthPx,
    scale.duration,
    clips.map(({ fromMs, toMs, level }) => [
      scale.coordinate(fromMs),
      scale.coordinate(toMs),
      level,
    ]),
    bands?.map(({ fromMs, toMs, status }) => [
      scale.coordinate(fromMs),
      scale.coordinate(toMs),
      status,
    ]),
  ]);
  // A color can represent different UTC intervals after its classification changes.
  // Reset its placement instead of moving old colors in time.
  const colorScope = JSON.stringify({
    unread: data?.coverage.unreadSpans,
    seen: data?.coverage.seenSpans,
    favorites: data?.coverage.favoriteSpans,
  });
  useLayoutMotion(
    root,
    `${data?.coverage.subjectId ?? ''}:${animateWindow ? 'focus' : `${fromMs}:${toMs}`}:${colorScope}`,
    geometry,
  );
  return (
    <TimelineRails
      root={root}
      status={bands?.map((band) => (
        <span
          key={band.fromMs}
          data-motion-key={`status:${band.fromMs}`}
          className={`status-band status-band-${band.status.toLowerCase()}`}
          data-brief-public={
            band.mixedLive && band.status !== 'PUBLIC' && band.durationsMs.PUBLIC > 0
              ? true
              : undefined
          }
          data-brief-private={
            band.mixedLive && band.status !== 'PRIVATE' && band.durationsMs.PRIVATE > 0
              ? true
              : undefined
          }
          aria-label={`${formatDateTime(scale.restore(scale.coordinate(band.fromMs)))} · ${(
            Object.entries(band.durationsMs) as [PublicStatus, number][]
          )
            .filter(([, ms]) => ms > 0)
            .map(([status, ms]) =>
              tr('{{v0}} {{v1}}秒', { v0: tr(STATUS_NAMES[status]), v1: Math.round(ms / 1000) }),
            )
            .join(' / ')}`}
          style={{
            left: position(band.fromMs),
            width: `${100 * (scale.position(band.toMs) - scale.position(band.fromMs))}%`,
          }}
        />
      ))}
      recording={surfaces.map(
        ({ tone, surface }) =>
          surface && (
            <svg
              key={tone}
              className="track-clip"
              data-seen={tone === 'favorite' ? undefined : tone === 'seen'}
              data-favorite={tone === 'favorite' ? true : undefined}
              data-motion-key={`coverage:${tone}`}
              viewBox="0 0 1000 100"
              preserveAspectRatio="none"
              role="img"
              aria-label={
                tr('{{v0}} · 录像 {{v1}} 秒', {
                  v0: formatDateTime(scale.restore(surface.extent.fromMs)),
                  v1: Math.round(surface.extent.coveredMs) / 1000,
                }) + (tone === 'favorite' ? ` · ${tr('喜欢')}` : '')
              }
              style={coverageGeometry(surface.extent, 0, scale.duration)}
            >
              <defs>
                <linearGradient id={`${sheenId}:${tone}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" className="coverage-edge" />
                  <stop offset=".12" className="coverage-light" />
                  <stop offset=".42" className="coverage-base" />
                  <stop offset=".55" className="coverage-shade" />
                  <stop offset=".82" className="coverage-base" />
                  <stop offset="1" className="coverage-light" />
                </linearGradient>
              </defs>
              {surface.paths.map(({ level, d }) => (
                <path
                  key={level}
                  d={d}
                  fill={`url(#${sheenId}:${tone})`}
                  opacity={0.35 + (0.65 * level) / 15}
                />
              ))}
            </svg>
          ),
      )}
    />
  );
});
