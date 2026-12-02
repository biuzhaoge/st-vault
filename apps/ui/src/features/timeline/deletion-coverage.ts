import type { MediaTimeRange } from '@st-vault/api-schema';
import {
  type DeletionProjection,
  pendingProjection,
  projectionRanges,
} from '../../shared/lib/deletion-projection';
import { mergeTimeRanges, subtractRanges } from '../../shared/lib/time-ranges';
import type { TrackData } from './track-data';
import { emptyUnitRanges } from './unit-visibility';

/** Known deletions, unverified pages and archive-confirmed survivors have different meanings. */
export function deletionCoverage(
  coverage: TrackData['coverage'] | undefined,
  entries: DeletionProjection[],
  refreshing: MediaTimeRange[] = [],
) {
  const holes: MediaTimeRange[] = [],
    pending: MediaTimeRange[] = [],
    survivors: MediaTimeRange[] = [];
  if (coverage) {
    const publications = coverage.revisionSpans ?? [coverage];
    const observations = coverage.visibleUnitRanges ?? [];
    for (const proof of observations) {
      const newer = publications.filter((r) => r.revision > proof.revision);
      holes.push(...subtractRanges(emptyUnitRanges([proof]), newer));
      const published = [
        ...newer,
        ...subtractRanges(
          publications.filter((r) => r.revision === proof.revision),
          refreshing,
        ),
      ];
      survivors.push(...subtractRanges(proof.spans, published));
    }
    for (const entry of entries) {
      if (!pendingProjection(entry, coverage.subjectId, coverage.revision)) continue;
      const revision = entry.job.deletionRevision;
      const reconciled =
        revision === undefined
          ? []
          : [...publications, ...observations].filter((r) => r.revision >= revision);
      const known = projectionRanges(entry, coverage.protectedSpans);
      holes.push(...subtractRanges(known, reconciled));
      if (entry.target.kind === 'range' && entry.target.mode === 'unliked')
        pending.push(
          ...subtractRanges(
            [entry.target],
            [
              ...entry.ranges,
              ...(entry.protectedRanges ?? []),
              ...(coverage.protectedSpans ?? []),
              ...reconciled,
            ],
          ),
        );
    }
  }
  const hidden = mergeTimeRanges(holes),
    unverified = mergeTimeRanges(pending);
  return {
    holes: hidden,
    pending: unverified,
    survivors: subtractRanges(mergeTimeRanges(survivors), [...hidden, ...unverified]),
  };
}
