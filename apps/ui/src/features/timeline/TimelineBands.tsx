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
import { memo, useId, useMemo, useRef, type ReactNode, type Ref } from 'react';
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
export function TrackLoading({
  cached,
  pendingRanges,
  scale,
}: {
  cached?: ViewWindow;
  pendingRanges?: ViewWindow[];
  scale: TimelineScale;
}) {
  if (!cached) return <span className="track-loading" aria-hidden="true" />;
  const gaps = [
    [0, Math.min(1, scale.position(cached.fromMs))],
    [Math.max(0, scale.position(cached.toMs)), 1],
    ...(pendingRanges ?? []).map(({ fromMs, toMs }) => [
      Math.max(0, scale.position(fromMs)),
      Math.min(1, scale.position(toMs)),
    ]),
  ];
  return gaps.map(([left, right], edge) =>
    right > left ? (
      <span
        key={edge}
        className="track-loading"
        aria-hidden="true"
        style={{ left: `${left * 100}%`, right: `${(1 - right) * 100}%` }}
      />
    ) : null,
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
  const deletions = useDeletionProjections();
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
